// oxlint-disable import/max-dependencies, eslint/max-lines -- The kit holds diagnosis, the round, the reshare and the grant together.
// F9 の復旧の K（docs/i6-log-repair.md「復旧の順序と確定点」の 1〜5）。キットのオリジンだけが鍵と持ち分を持つ。
// N は公開の確定まで端末一覧を読めない（RepairBrowser）。新しい世代の役割と期限の墓標は、K が認証済みの一覧から求める。
import type { DeviceInfo, DeviceList, KeyPurpose, LogRepairRound, SyncHead } from "@rime/api-types";
import { currentSyncRules } from "@rime/api-types";
import { ApiFailure, jobProtocol, type ApiClient } from "../api/index.ts";
import {
  acquireRegistration,
  failure,
  getRecoveryState,
  saveRecoveryState,
  type DbSource,
  type RegistrationLease,
} from "../storage/index.ts";
import { RepairControl, type Begun } from "../sync/repair-control.ts";
import type { RepairCapsule } from "../sync/repair-capsule.ts";
import {
  checkServerRules,
  diagnoseLog,
  RepairUnavailable,
  type Diagnosis,
  type FailedLog,
} from "../sync/repair-diagnosis.ts";
import { readableBlocks, repairedCheckpoint, repairedState } from "../sync/repair-state.ts";
import {
  cancelRevocation,
  devices,
  finishReshare,
  offerReshare,
  pairingInvite,
  recoverySource,
  reshareOperation,
  type ReshareOperation,
  type ResharedPair,
  type ReshareSource,
} from "./index.ts";
import type { KitWasm, RecoveryRecipient } from "./recovery-kit.ts";
import { registrationClient } from "./writer-client.ts";

export type RepairWasm = KitWasm;

type Both<T> = Record<KeyPurpose, T>;
interface Offers {
  pairs: Both<ResharedPair>;
  ops: Both<ReshareOperation>;
}

export interface RepairTarget {
  key: string;
  name: string;
  kind: DeviceInfo["kind"] | "unknown";
  /** 書込み・委任（S）か、範囲内に追加（D）か。 */
  reason: "author" | "descendant";
}

export type RepairBegin =
  | {
      kind: "own";
      round: LogRepairRound;
      targetCount: number;
      expiredKits: string[];
    }
  | {
      /** 別のキットが回を占有している（開始通知の照会）。このキットが適格なら中止できる。 */
      kind: "other";
      round: LogRepairRound;
      targetCount: number;
    };

/** キットの失効の予約（L73「キットの失効予約を確認」）。期限を過ぎたものは返さない。 */
export function pendingKitRevocation(list: DeviceList, key: string, now: number) {
  const self = list.devices.find((device) => device.device_key === key);
  return self?.state === "revocation_pending" && (self.revocation_at ?? 0) > now
    ? { at: self.revocation_at ?? 0 }
    : undefined;
}

/**
 * 回の占有中は、占有したキット以外はログを読めない（サーバが 503）。そのとき一覧で回と件数だけを照合する
 * （L129 の「一覧に件数があり、ログの読取りが 503」）。件数が無ければ undefined。
 */
export async function repairTargetCount(
  wasm: RepairWasm,
  origin: string,
  file: Uint8Array,
  fetcher?: typeof fetch,
  protocol: 1 | 2 = jobProtocol,
): Promise<number | undefined> {
  const { api, source } = await recoverySource(wasm, origin, file, fetcher, protocol);
  try {
    const list = await devices(api);
    return list.account_id === source.accountId ? list.repair_target_count : undefined;
  } finally {
    source.key.free();
  }
}

export class RepairKit {
  private begun?: Begun;
  private targetKeys?: { authors: string[]; descendants: string[] };
  private revoked?: { version: number; at: number };
  private revokeBody: ReturnType<RepairControl["revokeBody"]> | undefined;
  private recipient?: string;
  private lease: RegistrationLease | undefined;
  /** 直前の引継ぎで照合した、回の間に予約時刻が来たキット。 */
  expiredKits: string[] = [];

  private constructor(
    private readonly wasm: RepairWasm,
    private readonly connection: DbSource,
    private readonly client: ApiClient,
    private readonly source: ReshareSource,
    private readonly signerKey: string,
    readonly diagnosis: FailedLog,
  ) {}

  get key(): string {
    return this.source.key.publicKey;
  }

  get accountId(): string {
    return this.source.accountId;
  }

  private get api(): ApiClient {
    return this.lease === undefined
      ? this.client
      : registrationClient(this.client, this.lease.writer);
  }

  private get db(): DbSource {
    return this.lease?.writer ?? this.connection;
  }

  /**
   * キットのファイルを開いて診断する。現行の読み手で最後まで読めれば `readable`（復旧は要らない）。
   * 止まった位置が X と確かめられた場合だけ、復旧の回に使えるキットを返す。
   */
  static async open(
    wasm: RepairWasm,
    db: DbSource,
    origin: string,
    file: Uint8Array,
    fetcher?: typeof fetch,
    protocol: 1 | 2 = jobProtocol,
  ): Promise<{ kind: "readable"; head: SyncHead } | { kind: "failed"; kit: RepairKit }> {
    const { api, source, signerKey } = await recoverySource(wasm, origin, file, fetcher, protocol);
    try {
      const reader = { wasm, api, accountId: source.accountId, key: source.key, signerKey };
      const diagnosis: Diagnosis = await diagnoseLog(reader, source.anchor);
      if (diagnosis.kind === "readable") {
        source.key.free();
        return { kind: "readable", head: diagnosis.row.head };
      }
      return { kind: "failed", kit: new RepairKit(wasm, db, api, source, signerKey, diagnosis) };
    } catch (error) {
      source.key.free();
      throw error;
    }
  }

  async list(): Promise<DeviceList> {
    const list = await devices(this.client);
    if (list.account_id !== this.accountId) throw new ApiFailure("invalid_response");
    return list;
  }

  now(): number {
    return this.client.now();
  }

  /** 失効の予約の取消（既存の取消。回の占有中はサーバが止める）。 */
  cancelOwnRevocation(): Promise<void> {
    return cancelRevocation(this.client, this.key);
  }

  /** 開始の入口で現行の規則に揃え、回を始める（または占有中の回を照会する）。 */
  async begin(replace?: LogRepairRound): Promise<RepairBegin> {
    await checkServerRules(this.client);
    const { previous, failed, head } = this.diagnosis;
    const control = new RepairControl(this.client);
    const begun = await control.begin(
      this.accountId,
      { rules_id: currentSyncRules().rules_id, previous: previous.head, failed, head },
      (replace?.generation ?? 0) + 1,
      replace,
    );
    if (begun.kit !== this.key)
      return { kind: "other", round: begun.round, targetCount: begun.repair_target_count };
    const range = this.range(begun);
    try {
      const authors = range.authors;
      const descendants = range.descendants;
      if (authors.includes(this.key) || descendants.includes(this.key))
        throw new RepairUnavailable("kit");
      this.targetKeys = { authors, descendants };
    } finally {
      range.free();
    }
    this.begun = begun;
    return {
      kind: "own",
      round: begun.round,
      targetCount: begun.repair_target_count,
      expiredKits: begun.expired_kits,
    };
  }

  private range(begun: Begun) {
    const anchor = this.wasm.TrustAnchor.fromBytes(this.diagnosis.previous.anchor);
    try {
      return this.wasm.checkRepairRange(anchor, {
        boundary: {
          failed: begun.round.range.failed,
          head: begun.round.range.head,
          registration_version: begun.round.registration_version,
        },
        entries: this.diagnosis.entries,
        registrations: begun.registrations,
      });
    } finally {
      anchor.free();
    }
  }

  /** S と D を認証済みの一覧の名前と合わせて全件返す。一覧に無い鍵も省かない。 */
  targets(list: DeviceList): RepairTarget[] {
    const keys = this.targetKeys;
    if (keys === undefined) failure();
    const byKey = new Map(list.devices.map((device) => [device.device_key, device]));
    const entry = (key: string, reason: RepairTarget["reason"]): RepairTarget => {
      const device = byKey.get(key);
      return { key, name: device?.name ?? "", kind: device?.kind ?? "unknown", reason };
    };
    const authors = new Set(keys.authors);
    return [
      ...keys.authors.map((key) => entry(key, "author")),
      ...keys.descendants.filter((key) => !authors.has(key)).map((key) => entry(key, "descendant")),
    ];
  }

  /** 同意の後で失効を確定する。応答を失っても同じ本文の再送で同じ確定に収束する。 */
  async revoke(): Promise<void> {
    const begun = this.begun;
    const keys = this.targetKeys;
    if (begun === undefined || keys === undefined) failure();
    const control = new RepairControl(this.client);
    this.revokeBody ??= control.revokeBody(
      begun.round,
      begun.member_version + (await this.deadlinesSince(this.roundStart(), this.targetSet())),
      keys.authors,
      keys.descendants,
    );
    try {
      const version = await control.revoke(this.revokeBody);
      this.revoked = { version, at: this.client.now() };
    } catch (error) {
      // 確定しなかった要求だけ作り直す（別の期限の到来でメンバー版が進んだ場合）。応答を失った場合は同じ本文を再送する。
      if (error instanceof ApiFailure && error.code === "conflict") this.revokeBody = undefined;
      throw error;
    }
  }

  private roundStart(): number {
    const begun = this.begun;
    if (begun === undefined) failure();
    return begun.round.expires_at - 30 * 60;
  }

  private targetSet(): Set<string> {
    const keys = this.targetKeys;
    if (keys === undefined) failure();
    return new Set([...keys.authors, ...keys.descendants]);
  }

  /** `since` より後に予約時刻が来て墓標になったキット（対象を除く）の数。 */
  private async deadlinesSince(since: number, targets: Set<string>): Promise<number> {
    const list = await this.list();
    return expiredKits(list, since, this.client.now(), targets, this.key).length;
  }

  async cancel(round: LogRepairRound): Promise<void> {
    await new RepairControl(this.client).cancel(round);
  }

  /** 回に結んだ二用途の再共有。N は新しいブラウザだけ（キットへは結べない）。 */
  async offer(recipient: RecoveryRecipient, signal?: AbortSignal): Promise<void> {
    if (this.revoked === undefined || this.lease !== undefined || recipient.invite === null)
      failure();
    if (this.recipient !== undefined && this.recipient !== recipient.deviceKey) failure();
    this.lease = await acquireRegistration(this.connection, {
      kind: "kit-offer",
      origin: this.client.origin,
      expected: null,
      ...(signal === undefined ? {} : { signal }),
    });
    try {
      const { invite, deviceKey } = recipient;
      if (pairingInvite(invite, this.api.origin).device_key !== deviceKey) failure();
      const slot = this.slot(deviceKey);
      const saved = await getRecoveryState<Offers>(this.db, slot);
      const ops = saved?.ops ?? { user: reshareOperation(), signer: reshareOperation() };
      const offer = (purpose: KeyPurpose) =>
        offerReshare(
          this.wasm,
          this.db,
          this.api,
          this.source,
          invite,
          "Recovered browser",
          "browser",
          purpose,
          ops[purpose],
        );
      const user = await offer("user");
      const pairs = { user, signer: await offer("signer") };
      await saveRecoveryState(this.db, slot, { pairs, ops });
      this.recipient = deviceKey;
    } finally {
      await this.release();
    }
  }

  private slot(recipient: string) {
    return {
      kind: "kit-recovery",
      origin: this.client.origin,
      source: this.key,
      recipient,
    } as const;
  }

  async release(): Promise<void> {
    const lease = this.lease;
    await lease?.end();
    if (this.lease === lease) this.lease = undefined;
  }

  /**
   * N の二用途の保存を一覧で確かめてから、作り直した状態と grant を渡す。メンバー版は、失効の確定の応答に
   * N の成立・その後に来た予約の期限・K の自己失効を足したもの。期限の到来で公開が衝突したら、呼び直して作り直す。
   */
  // oxlint-disable-next-line eslint/max-lines-per-function -- the share and grant handles are released in the same scope
  async handoff(): Promise<RepairCapsule> {
    const begun = this.begun;
    const revoked = this.revoked;
    const recipient = this.recipient;
    if (begun === undefined || revoked === undefined || recipient === undefined) failure();
    const offer = await getRecoveryState<Offers>(this.connection, this.slot(recipient));
    const list = await this.list();
    const now = this.client.now();
    const browser = list.devices.find((entry) => entry.device_key === recipient);
    if (offer === undefined || browser?.kind !== "browser" || browser.state !== "active") failure();
    for (const purpose of ["user", "signer"] as const) {
      if (
        !browser.pairs.some(
          (pair) =>
            pair.pair_id === offer.pairs[purpose].pairId &&
            pair.purpose === purpose &&
            pair.state === "active",
        )
      )
        failure();
    }
    const targets = this.targetSet();
    const expired = expiredKits(list, this.roundStart(), now, targets, this.key);
    this.expiredKits = expired;
    const roles = liveRoles(list, now, targets, this.key);
    if (!roles.browsers.includes(recipient)) roles.browsers.push(recipient);
    const memberVersion =
      revoked.version + 1 + expiredKits(list, revoked.at, now, targets, this.key).length + 1;
    const { previous, entries } = this.diagnosis;
    const state = previous.state;
    if (state === undefined) throw new RepairUnavailable("kit");
    const blocks = readableBlocks(
      this.wasm,
      this.source.key,
      this.accountId,
      previous,
      entries.flatMap((entry) => (entry.kind === "record" ? [entry.record] : [])),
      this.signerKey,
    );
    const plain = repairedCheckpoint(
      repairedState(state, blocks, begun.round.range.head),
      this.client.protocol,
    );
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const range = this.range(begun);
    try {
      const user = await this.source.share("user", list);
      try {
        const signer = await this.source.share("signer", list);
        try {
          const grant = this.wasm.grantLogRepair(
            this.source.key,
            range,
            user,
            signer,
            offer.pairs.user.context,
            offer.pairs.signer.context,
            {
              round: {
                store: begun.round.store,
                repair_id: begun.round.repair_id,
                generation: begun.round.generation,
              },
              user_pair: offer.pairs.user.pairId,
              signer_pair: offer.pairs.signer.pairId,
              member_version: memberVersion,
              browsers: roles.browsers,
              kits: roles.kits,
              eligible: [...roles.browsers, ...roles.kits],
              expired,
            },
            salt,
            plain,
          );
          try {
            return {
              kitKey: this.key,
              round: begun.round,
              registrations: begun.registrations,
              memberVersion,
              browsers: roles.browsers,
              kits: roles.kits,
              state: plain,
              salt,
              grant: grant.toBytes(),
            };
          } finally {
            grant.free();
          }
        } finally {
          signer.free();
        }
      } finally {
        user.free();
      }
    } finally {
      range.free();
    }
  }

  /** 公開の後に再共有の再送材料を片付ける（K は公開と同じ取引で自己失効している）。 */
  async finish(): Promise<void> {
    const recipient = this.recipient;
    if (recipient === undefined) return;
    const offer = await getRecoveryState<Offers>(this.connection, this.slot(recipient));
    if (offer === undefined) return;
    await Promise.all(
      (["user", "signer"] as const).map((purpose) =>
        finishReshare(
          this.connection,
          this.client,
          offer.pairs[purpose].enrollmentId,
          offer.ops[purpose],
        ).catch(() => {}),
      ),
    );
  }

  free(): void {
    void this.release().catch(() => {});
    this.source.key.free();
  }
}

/** 予約の期限が [since, now] に来て墓標になったキット。対象と自分は除く。 */
export function expiredKits(
  list: DeviceList,
  since: number,
  now: number,
  targets: ReadonlySet<string>,
  self: string,
): string[] {
  return list.devices
    .filter(
      (device) =>
        device.kind === "recovery_kit" &&
        device.device_key !== self &&
        !targets.has(device.device_key) &&
        device.state === "revoked" &&
        device.revocation_at !== undefined &&
        device.revocation_at > since &&
        device.revocation_at <= now,
    )
    .map((device) => device.device_key)
    .toSorted();
}

/** 新しい世代の役割。対象・期限切れ・使ったキットを除いた、今の有効な端末とキット。 */
export function liveRoles(
  list: DeviceList,
  now: number,
  targets: ReadonlySet<string>,
  self: string,
): { browsers: string[]; kits: string[] } {
  const live = list.devices.filter(
    (device) =>
      device.device_key !== self &&
      !targets.has(device.device_key) &&
      (device.state === "active" ||
        (device.state === "revocation_pending" && (device.revocation_at ?? 0) > now)),
  );
  return {
    browsers: live
      .filter((device) => device.kind === "browser")
      .map((device) => device.device_key)
      .toSorted(),
    kits: live
      .filter((device) => device.kind === "recovery_kit")
      .map((device) => device.device_key)
      .toSorted(),
  };
}

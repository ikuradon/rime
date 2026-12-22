// oxlint-disable import/max-dependencies, eslint/max-lines -- The kit holds diagnosis, the round, the reshare and the grant together.
// F9 の復旧の K（docs/i6-log-repair.md「復旧の順序と確定点」の 1〜5）。キットのオリジンだけが鍵と持ち分を持つ。
// N は公開の確定まで端末一覧を読めない（RepairBrowser）。新しい世代の役割と期限の墓標は、K が認証済みの一覧から求める。
import type { DeviceInfo, DeviceList, KeyPurpose, LogRepairRound, SyncHead } from "@rime/api-types";
import type { LogBasis } from "../sync/log-basis.ts";
import {
  loadRepairRevoke,
  removeRepairRevoke,
  saveRepairRevoke,
  type StoredRevoke,
} from "../sync/repair-evidence.ts";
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
import { RECOVERED_BROWSER_NAME } from "./recovery-names.ts";
import { RepairControl, RepairTakeoverDeclined, type Begun } from "../sync/repair-control.ts";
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
import { cancelEnrollment } from "./initial.ts";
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
      /** この回の失効の要求を、前に（別のタブ・前の読み込みで）保存して送っている。 */
      storedRevoke: boolean;
    }
  | {
      /**
       * 別のキットが回を占有している（開始通知の照会）か、回が段階 U の保留にある（開始したキット自身の回を含む）。
       * このキットが適格なら中止できる。
       */
      kind: "other";
      round: LogRepairRound;
      targetCount: number;
      /** このキットが、照会した回の範囲（認証済みの登録の根拠から求めた S と D）の外にある。 */
      outside: boolean;
      /** 照会の応答の時点で、回が段階 U の保留にある（`RepairFound.held`）。 */
      held: boolean;
      /** 照会した回を占有しているのはこのキット自身（`RepairFound.mine`）。 */
      mine: boolean;
    };

/** 回を始めずに照会した、占有中の回（L129-2 の保留中の照会を含む）。 */
export interface RepairFound {
  round: LogRepairRound;
  targetCount: number;
  /** このキットが、照会した回の範囲（S と D）の外にある。 */
  outside: boolean;
  /**
   * 照会を送る前に同じサーバから受け取った時刻（`GET /v1/server` の `server_time`）が回の固定の期限に達しており、
   * その後の照会がその回を返した。サーバは通常の回を期限で閉じてから照会に答え（`expire_log_repair`）、公開 intent
   * が残る間の照会には段階 U の保留（`held`）のときだけ答える（L129-2 の `held_repair_control`）。そのため、この二つが
   * そろうことは段階 U の保留の根拠になる。端末の推定の時刻（`ApiClient.now`）は使わない。根拠がそろわなければ
   * false（期限の前の保留は区別できず、通常の占有として扱う）。
   */
  held: boolean;
  /** 照会した回を占有しているのは、このキット自身（サーバの応答の `kit`）。別のキットの回だけを交代できる。 */
  mine: boolean;
}

/**
 * 原子的な交代の要求（docs/i6-log-repair.md「別の根拠による中止・交代」）。照会で確かめた回（`replace`）と、新しい回の
 * ID と op_id。結果が分からなかった交代は、この同じ値（同じ本文と op_id）で送り直す。
 */
export interface RepairTakeover {
  replace: LogRepairRound;
  repairId: string;
  operation: string;
}

/**
 * 中止の応答を確かめられない失敗か。拒否と見なすのは、サーバが誤りの本文つきの 4xx で明示に拒否した場合だけ
 * （L73 の「キットの中止の結果が不明」の行）。それ以外（通信の途絶、5xx、読めない・形の違う応答、状態と本文の
 * 合わない応答）は結果不明として、同じ要求の再送で確かめる。
 */
export function cancelOutcomeUnknown(cause: unknown): boolean {
  return !(
    cause instanceof ApiFailure &&
    cause.status !== undefined &&
    cause.status >= 400 &&
    cause.status < 500 &&
    cause.code !== "invalid_response"
  );
}

/**
 * 交代の結果を確かめられない失敗か。中止と同じく、サーバの明示の拒否（誤りの本文つきの 4xx）と、読める応答で
 * 交代しなかったと答えた場合（`RepairTakeoverDeclined`）だけを結果が分かったものとし、それ以外は同じ本文と op_id の
 * 再送で確かめる。
 */
export function takeoverOutcomeUnknown(cause: unknown): boolean {
  return !(cause instanceof RepairTakeoverDeclined) && cancelOutcomeUnknown(cause);
}

/** 同じ回（ID と世代）か。 */
export function sameRepairRound(a: LogRepairRound, b: LogRepairRound): boolean {
  return a.repair_id === b.repair_id && a.generation === b.generation;
}

/** キットの失効の予約（L73「キットの失効予約を確認」）。期限を過ぎたものは返さない。 */
export function pendingKitRevocation(list: DeviceList, key: string, now: number) {
  const self = list.devices.find((device) => device.device_key === key);
  return self?.state === "revocation_pending" && (self.revocation_at ?? 0) > now
    ? { at: self.revocation_at ?? 0 }
    : undefined;
}

/**
 * 回の占有中にキットのログの読取りが 503 になったとき（L138 で公開鎖を読める適格なキット以外、または公開 intent の後や
 * L129 の照合待ち・保留）、一覧で回と件数だけを照合する（L129 の「一覧に件数があり、ログの読取りが 503」）。
 * 件数が無ければ undefined。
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

/** 確定しなかった旧い再共有の登録を閉じ、その再送の材料を片付ける（同じ回で再共有し直す前）。 */
async function closeOffers(
  db: DbSource,
  api: ApiClient,
  saved: Offers,
  purposes: readonly KeyPurpose[],
): Promise<void> {
  for (const purpose of purposes) {
    const { enrollmentId } = saved.pairs[purpose];
    // oxlint-disable-next-line eslint/no-await-in-loop -- each stale enrollment closes before the next offer
    await cancelEnrollment(api, enrollmentId).catch(ignoreClosed);
    // oxlint-disable-next-line eslint/no-await-in-loop -- see above
    await finishReshare(db, api, enrollmentId, saved.ops[purpose]);
  }
}

function ignoreClosed(error: unknown): void {
  if (!(error instanceof ApiFailure && ["enrollment_closed", "not_found"].includes(error.code)))
    throw error;
}

/**
 * 照会の前に同じサーバから受け取った時刻が、照会が返した回の固定の期限に達している（`RepairFound.held` の根拠）。
 * 開始したキット自身の回にも同じ根拠を使う。
 */
function isHeld(begun: Begun, serverTime: number): boolean {
  return serverTime >= begun.round.expires_at;
}

function sameRound(a: LogRepairRound | undefined, b: LogRepairRound): boolean {
  return a !== undefined && a.repair_id === b.repair_id && a.generation === b.generation;
}

function sameStoredRound(stored: StoredRevoke, round: LogRepairRound): boolean {
  return stored.repairId === round.repair_id && stored.generation === round.generation;
}

type RevokeBody = ReturnType<RepairControl["revokeBody"]>;

function isRevokeBody(value: unknown): value is RevokeBody {
  return (
    typeof value === "object" &&
    value !== null &&
    "action" in value &&
    value.action === "revoke" &&
    "op_id" in value &&
    typeof value.op_id === "string"
  );
}

export class RepairKit {
  private begun?: Begun;
  private targetKeys?: { authors: string[]; descendants: string[] };
  private revoked: { version: number } | undefined;
  /** 今の回で保存済みの失効の要求があるか（begin で照合する）。 */
  private storedRevoke = false;
  private recipient: string | undefined;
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
    basis?: LogBasis,
  ): Promise<{ kind: "readable"; head: SyncHead } | { kind: "failed"; kit: RepairKit }> {
    const { api, source, signerKey } = await recoverySource(wasm, origin, file, fetcher, protocol);
    try {
      const reader = { wasm, api, accountId: source.accountId, key: source.key, signerKey };
      const diagnosis: Diagnosis = await diagnoseLog(reader, source.anchor, basis);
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
    const serverTime = await checkServerRules(this.client);
    const begun = await new RepairControl(this.client).begin(
      this.accountId,
      this.repairRange(),
      (replace?.generation ?? 0) + 1,
      replace,
    );
    return this.accept(begun, serverTime);
  }

  /**
   * 原子的な交代（docs/i6-log-repair.md「別の根拠による中止・交代」）。照会で確かめた別のキットの回の中止と、この
   * キットの新しい回の開始を一つの要求で送る。旧い占有者は、サーバが引継ぎ先の記録に残すので取り返せない。
   * 戻ると分かるのは、サーバが交代を確定したこと（同じ要求の再送では保存済みの応答のこともある）だけ。応答の回が
   * 今も占有中か、保留かは言えないので、今の回は `current` の新しい照会で確かめる。送る前に規則の確認はしない
   * （規則が違えばサーバが拒否する）。結果が分からない同じ交代の再送を、送る前の確認の失敗で止めないため。
   */
  async takeover(request: RepairTakeover): Promise<void> {
    await new RepairControl(this.client).takeover(
      this.accountId,
      this.repairRange(),
      request.replace,
      request.repairId,
      request.operation,
    );
  }

  /**
   * 今の回を確かめて受け取る（交代の確定の後）。#167 と同じ根拠（照会の前に同じサーバから受け取った時刻と、その後の
   * 照会）で保留を判断し、自分の通常の回なら `begin` と同じ照合で受け取る。回が無ければ conflict（新しい回は始めない）。
   */
  async current(): Promise<RepairBegin> {
    const serverTime = await checkServerRules(this.client);
    const begun = await new RepairControl(this.client).discover(this.accountId, this.repairRange());
    return this.accept(begun, serverTime);
  }

  private repairRange() {
    const { previous, failed, head } = this.diagnosis;
    return { rules_id: currentSyncRules().rules_id, previous: previous.head, failed, head };
  }

  /** 開始・交代の応答を受け取る。`serverTime` は要求の前に同じサーバから受け取った時刻。 */
  private async accept(begun: Begun, serverTime: number): Promise<RepairBegin> {
    // 開始したキット自身の回でも、段階 U の保留なら（別のキットと同じ根拠: 送る前の server_time とその後の照会）、
    // 同意の画面に戻さず保留の表示と中止の導線に進める（L129-2。開始した K も中止できる）。
    if (begun.kit !== this.key || isHeld(begun, serverTime))
      return { kind: "other", ...this.found(begun, serverTime) };
    if (!sameRound(this.begun?.round, begun.round)) {
      // 回が変われば、前の回の失効・N・期限の照合を使わない。
      this.revoked = undefined;
      this.recipient = undefined;
      this.expiredKits = [];
    }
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
    const stored = await loadRepairRevoke(this.connection, this.client.origin, this.key);
    this.storedRevoke = stored !== undefined && sameStoredRound(stored, begun.round);
    return {
      kind: "own",
      round: begun.round,
      targetCount: begun.repair_target_count,
      expiredKits: begun.expired_kits,
      storedRevoke: this.storedRevoke,
    };
  }

  /**
   * 回を始めずに、占有中の回を照会する（世代 0。回が無ければ conflict で止まり、新しい回は始まらない）。
   * 保留中（L129-2）も、適格なキットはこの照会で回を知り、中止の本文に署名できる。
   */
  async discover(): Promise<RepairFound> {
    const serverTime = await checkServerRules(this.client);
    const begun = await new RepairControl(this.client).discover(this.accountId, this.repairRange());
    return this.found(begun, serverTime);
  }

  /** `serverTime` は、この照会を送る前に同じサーバから受け取った時刻（`RepairFound.held`）。 */
  private found(begun: Begun, serverTime: number): RepairFound {
    const range = this.range(begun);
    try {
      const outside = !range.authors.includes(this.key) && !range.descendants.includes(this.key);
      const held = isHeld(begun, serverTime);
      const mine = begun.kit === this.key;
      return { round: begun.round, targetCount: begun.repair_target_count, outside, held, mine };
    } finally {
      range.free();
    }
  }

  /**
   * 中止の応答を受け取った後、このキットが新しい回を始められるかを照合する（L129 の「中止の応答を受け取った」の行）。
   * P の recoverer であることは、サーバがこのキットの中止を受け付けた（自分の要求への応答）ことで、T の外は回の
   * 登録の根拠から求めた範囲で、有効であることは認証済みの一覧で確かめる。どれかを確かめられなければ false。
   */
  async canRestart(outside: boolean): Promise<boolean> {
    if (!outside) return false;
    try {
      return pendingOrActive(await this.list(), this.key, this.client.now());
    } catch {
      return false;
    }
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

  /**
   * サーバの回の照会（占有している自分の回を begin で照会し直す）。応答のメンバー版と、この回の間に予約の期限が
   * 来たキットは、サーバが回に記録した根拠そのもの（中 4）。回が変わっていれば止める。
   */
  private async refresh(): Promise<Begun> {
    const begun = this.begun;
    if (begun === undefined) failure();
    const { previous, failed, head } = this.diagnosis;
    // 一回だけの照会。この画面の回が別のタブで終わっていても、新しい回を始めない（直し 2 の高 1）。
    const fresh = await new RepairControl(this.client).query(
      this.accountId,
      { rules_id: currentSyncRules().rules_id, previous: previous.head, failed, head },
      begun.round,
    );
    if (fresh.kit !== this.key) throw new ApiFailure("conflict");
    return fresh;
  }

  /**
   * 同意の後で失効を確定する。要求は回に結び、送る前にキットの保存に置く。同じ回では保存した本文だけを送り直し
   * （再読み込み・別のタブ・応答の喪失）、確定を照合できた場合だけ進む。回が変われば前の要求は使わない（高 1）。
   * 期限の到来でメンバー版が進み、確定しなかった要求だけは、サーバの照会で作り直して一度だけ送り直す。
   */
  async revoke(): Promise<void> {
    const begun = this.begun;
    const keys = this.targetKeys;
    if (begun === undefined || keys === undefined) failure();
    const lease = await acquireRegistration(this.connection, {
      kind: "kit-offer",
      origin: this.client.origin,
      expected: null,
    });
    try {
      const db = lease.writer;
      const control = new RepairControl(this.client);
      const build = async () => {
        const fresh = await this.refresh();
        const body = control.revokeBody(
          begun.round,
          fresh.member_version,
          keys.authors,
          keys.descendants,
        );
        await saveRepairRevoke(db, this.client.origin, this.key, {
          repairId: begun.round.repair_id,
          generation: begun.round.generation,
          body,
        });
        return body;
      };
      const stored = await loadRepairRevoke(db, this.client.origin, this.key);
      const body =
        stored !== undefined && sameStoredRound(stored, begun.round) && isRevokeBody(stored.body)
          ? stored.body
          : await build();
      let version: number;
      try {
        version = await control.revoke(body);
      } catch (error) {
        if (!(error instanceof ApiFailure && error.code === "conflict")) throw error;
        version = await control.revoke(await build());
      }
      // 保存済みの応答は回の照合より先に返るので、この画面の回がまだ占有中であることを確かめてから進む。
      await this.refresh();
      this.revoked = { version };
      this.storedRevoke = true;
    } finally {
      await lease.end();
    }
  }

  private targetSet(): Set<string> {
    const keys = this.targetKeys;
    if (keys === undefined) failure();
    return new Set([...keys.authors, ...keys.descendants]);
  }

  /** 自分の回を中止する（N の保存の確定を同じ回で続けられないとき）。 */
  async cancelRound(): Promise<void> {
    const begun = this.begun;
    if (begun === undefined) failure();
    await this.cancel(begun.round);
  }

  /** `operation` を渡すと、その op_id で送る（結果が分からなかった同じ中止の再送）。 */
  async cancel(round: LogRepairRound, operation?: string): Promise<void> {
    await new RepairControl(this.client).cancel(round, operation);
    await this.forgetRevoke(round).catch(() => {});
  }

  /** 終えた回（中止・公開）の保存した要求だけを消す。別のタブが始めた次の回の要求は残す（直し 2 の高 2）。 */
  private async forgetRevoke(round: LogRepairRound): Promise<void> {
    const lease = await acquireRegistration(this.connection, {
      kind: "kit-offer",
      origin: this.client.origin,
      expected: null,
    });
    try {
      const stored = await loadRepairRevoke(lease.writer, this.client.origin, this.key);
      if (stored !== undefined && sameStoredRound(stored, round))
        await removeRepairRevoke(lease.writer, this.client.origin, this.key);
    } finally {
      await lease.end();
    }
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
      // N には、越えた過去の H+1 のうち今回の P 以下で最後のアンカー（無ければ作成時のもの）を封入する（R-c）。
      const source = { ...this.source, anchor: this.diagnosis.anchor };
      const offer = (purpose: KeyPurpose) =>
        offerReshare(
          this.wasm,
          this.db,
          this.api,
          source,
          invite,
          RECOVERED_BROWSER_NAME,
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

  /**
   * N の保存の確定が、別のキットの期限の墓標による用途の一覧の版の競合になった後（docs/i6-log-repair.md「N の活性化中の
   * 期限」）、同じ回で同じ N に、確定しなかった用途だけを再共有し直す。N が確定済みの user を示した場合は、前に
   * 再共有した user と同じ持ち分であることを確かめて残し、signer だけを作り直す。確定しなかった旧い登録は先に閉じる。
   * 回の期限・N の束縛・失効の確定はサーバが再共有の開始で照合する（別の N や回の外へは結べない）。
   */
  async reoffer(recipient: RecoveryRecipient, signal?: AbortSignal): Promise<void> {
    if (
      this.revoked === undefined ||
      this.lease !== undefined ||
      recipient.invite === null ||
      this.recipient === undefined ||
      recipient.deviceKey !== this.recipient
    )
      failure();
    this.lease = await acquireRegistration(this.connection, {
      kind: "kit-offer",
      origin: this.client.origin,
      expected: null,
      ...(signal === undefined ? {} : { signal }),
    });
    try {
      const { invite, deviceKey, retainedUser } = recipient;
      if (pairingInvite(invite, this.api.origin).device_key !== deviceKey) failure();
      const slot = this.slot(deviceKey);
      const saved = await getRecoveryState<Offers>(this.db, slot);
      if (saved === undefined) failure();
      if (retainedUser !== null && retainedUser !== saved.pairs.user.pairId) failure();
      const redo: KeyPurpose[] = retainedUser === null ? ["user", "signer"] : ["signer"];
      await closeOffers(this.db, this.api, saved, redo);
      const source = { ...this.source, anchor: this.diagnosis.anchor };
      const pairs = { ...saved.pairs };
      const ops = { ...saved.ops };
      for (const purpose of redo) {
        ops[purpose] = reshareOperation();
        // oxlint-disable-next-line eslint/no-await-in-loop -- one wasm share at a time, in purpose order
        pairs[purpose] = await offerReshare(
          this.wasm,
          this.db,
          this.api,
          source,
          invite,
          RECOVERED_BROWSER_NAME,
          "browser",
          purpose,
          ops[purpose],
        );
      }
      await saveRecoveryState(this.db, slot, { pairs, ops });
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
    const recipient = this.recipient;
    if (begun === undefined || this.revoked === undefined || recipient === undefined) failure();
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
    // メンバー版と期限の墓標はサーバの照会から採る（今の版に K の自己失効の 1 を足す）。
    const fresh = await this.refresh();
    const expired = [...fresh.expired_kits].toSorted();
    this.expiredKits = expired;
    const roles = liveRoles(list, now, new Set([...targets, ...expired]), this.key);
    if (!roles.browsers.includes(recipient)) roles.browsers.push(recipient);
    const memberVersion = fresh.member_version + 1;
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
    if (this.begun !== undefined) await this.forgetRevoke(this.begun.round).catch(() => {});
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

/** このキットが認証済みの一覧で有効（失効の予約が期限前のものを含む）。 */
export function pendingOrActive(list: DeviceList, key: string, now: number): boolean {
  const self = list.devices.find((device) => device.device_key === key);
  return (
    self?.state === "active" ||
    (self?.state === "revocation_pending" && (self.revocation_at ?? 0) > now)
  );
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

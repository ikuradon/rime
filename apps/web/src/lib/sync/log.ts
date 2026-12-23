// oxlint-disable import/max-dependencies, eslint/max-lines -- the log coordinates storage, server transport, and verification
import {
  currentSyncRules,
  type AppendSyncRecord,
  type AppendSyncReply,
  type SyncHead,
} from "@rime/api-types";
import { ApiFailure, SyncRulesMismatch } from "../api/error.ts";
import { writableCheckpointVersion } from "./checkpoint.ts";
import { failure, noKeys, requireRequest } from "./failure.ts";
import { collisionAt, payload, suppressPush, validAppend, validateFold } from "./append-record.ts";
import type { CurrentDeviceRef } from "../storage/current-device.ts";
import type { DbSource } from "../storage/db.ts";
import type { JobWriter } from "../storage/job-writer.ts";
import { firstReadLog, readLatest, sameHead, type Reader } from "./read.ts";
import { bunkerDeadline } from "./bunker.ts";
import { confirmSharedGrant, reconcileAtHead } from "./reconcile.ts";
import { rotate } from "./rotate.ts";
import {
  clientView,
  currentRequest,
  lastNarrowing,
  narrowedSinceDecision,
  permissionsForShared,
  type recordTags,
  waitingConnects,
  withoutSecret,
} from "./state.ts";
import { LogStore, type LocalLog } from "./store.ts";
import type {
  AppendResult,
  CatchUpResult,
  IssueSecretResult,
  LogDecision,
  LogRecord,
  Pairing,
  PermissionLog,
  PermissionLogDiagnostic,
  PermissionSnapshot,
  PermissionsV2,
  RotateResult,
  VerifiedSuccessor,
} from "./types.ts";
import { hex, invariant, isDecision, u64, updateRequired } from "./wire.ts";
import { isApprovalRecord } from "./shared-wire.ts";

/**
 * 検証済みのログの中で、`after` の厳密な後続（位置 after.seq + 1、親が after と同じ位置と hash）の entry。
 * 条件つきの追記は、そこにしか着かない（設計 5.1.1 の F3・R1 の「P が分からない段階」）。
 */
function successorIn(row: LocalLog, after: SyncHead): VerifiedSuccessor | undefined {
  if (!u64(after.seq) || row.head.seq <= after.seq) return undefined;
  const entry = row.entries.get(after.seq + 1);
  if (entry?.parent === undefined || !sameHead(entry.parent, after)) return undefined;
  return entry.kind === "record"
    ? { kind: "record", seq: after.seq + 1, record: structuredClone(entry.record) }
    : { kind: "checkpoint", seq: after.seq + 1 };
}

/**
 * bunker URI を使った接続。secret から引けるのは、使った記録を手元に持つ間だけ（チェックポイントは使用済みの secret を
 * 持ち越さない）。
 */
function pairingIn(row: LocalLog, by: { secret: string } | { jobId: string }): Pairing | undefined {
  const { state } = row;
  let jobId = "jobId" in by ? by.jobId : undefined;
  if ("secret" in by)
    for (const entry of row.entries.values())
      if (
        entry.kind === "record" &&
        entry.record.kind === "decision" &&
        entry.record.consumeSecret === by.secret
      )
        jobId = entry.record.jobId;
  if (state === undefined || jobId === undefined) return undefined;
  const request = [...state.requests.values()].find(
    ({ consumedSecret, original }) => consumedSecret === true && original.jobId === jobId,
  );
  const effect = request?.original.effect;
  if (request === undefined || effect?.kind !== "connect" || !("permissionsV2" in effect))
    return undefined;
  const { client } = request.original;
  const history =
    row.history?.get(jobId) ??
    [...(state.shared?.historyCandidates.values() ?? [])].find(
      ({ record }) => record.jobId === jobId,
    );
  const entry = state.clients.get(client);
  return {
    client,
    jobId,
    permissions: effect.permissionsV2,
    ...(history === undefined ? {} : { display: history.record.display }),
    state: state.pending.has(jobId)
      ? "pending"
      : entry?.connected === true && entry.connectionSeq === request.originSeq
        ? "connected"
        : "ended",
  };
}

function positions(
  state: NonNullable<LocalLog["state"]>,
): Pick<PermissionSnapshot, "lastNarrowing" | "connectionSeq" | "waitingConnects"> {
  return {
    lastNarrowing(client) {
      const entry = state.clients.get(client);
      return entry === undefined ? 0 : lastNarrowing(entry);
    },
    connectionSeq: (client) => state.clients.get(client)?.connectionSeq ?? 0,
    waitingConnects: (client) => waitingConnects(state, client),
  };
}

function bunkerView(
  row: LocalLog,
  { bunker }: NonNullable<LocalLog["state"]>,
): Pick<PermissionSnapshot, "bunker" | "pairing"> {
  return {
    ...(bunker === undefined ? {} : { bunker: structuredClone(bunker) }),
    pairing: (by) => structuredClone(pairingIn(row, by)),
  };
}

/** 共有の状態の写しに、検証済みの確定の履歴を足す（版 2）。 */
/** スナップショットに写す、行のメンバー情報と、越えた最新の復旧（設定の写しの束縛と、新しい端末やキットに渡すアンカーに使う）。 */
function membership(
  row: LocalLog,
): Pick<PermissionSnapshot, "memberVersion" | "members" | "repair" | "repairAnchor"> {
  return {
    ...(row.memberVersion === undefined ? {} : { memberVersion: row.memberVersion }),
    ...(row.members === undefined ? {} : { members: [...row.members] }),
    ...(row.repair === undefined ? {} : { repair: { ...row.repair } }),
    ...(row.repairAnchor === undefined ? {} : { repairAnchor: row.repairAnchor.slice() }),
  };
}

/** 二つの行が、同じ最新の復旧（越えた H+1 の位置と hash。どちらも無いことを含む）を持つか。 */
function sameRepair(a: LocalLog, b: LocalLog): boolean {
  if (a.repair === undefined || b.repair === undefined) return a.repair === b.repair;
  return sameHead(a.repair, b.repair);
}

function sharedWithHistory(row: LocalLog): PermissionSnapshot["shared"] {
  const shared = structuredClone(row.state?.shared);
  if (shared !== undefined)
    for (const [id, entry] of row.history ?? []) shared.history.set(id, structuredClone(entry));
  return shared;
}

export interface PermissionLogOptions extends Reader {
  db: DbSource;
  signal?: AbortSignal;
  current?: CurrentDeviceRef;
  jobWriter?: JobWriter;
  /** Trusted bytes from TrustAnchor.first, a pairing envelope, or a kit. */
  anchor: Uint8Array;
}

/** The supplied device key remains owned by the caller. */
export function openPermissionLog(options: PermissionLogOptions): PermissionLog {
  return new DevicePermissionLog(options);
}

class DevicePermissionLog implements PermissionLog {
  private readonly store: LogStore;
  private readonly snapshots = new WeakMap<PermissionSnapshot, LocalLog>();
  private readonly anchor: Uint8Array;
  private stopped: PermissionLogDiagnostic | undefined;
  private lastSaved: SyncHead | undefined;
  /** Whether an append relies on the server's comparison of the head instead of another read before it. */
  private readonly direct: boolean;

  constructor(private readonly options: PermissionLogOptions) {
    const { api, accountId, key, db, anchor } = options;
    invariant(hex(accountId) && api.signer?.publicKey === key.publicKey);
    this.anchor = anchor.slice();
    this.direct = options.jobWriter !== undefined && api.protocol === 2;
    this.store = new LogStore({
      db,
      origin: api.origin,
      accountId,
      deviceKey: key.publicKey,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.current === undefined ? {} : { current: options.current }),
      ...(options.jobWriter === undefined ? {} : { jobWriter: options.jobWriter }),
    });
  }

  async catchUp(minimumSeq = 0): Promise<CatchUpResult> {
    try {
      requireRequest(u64(minimumSeq), "minimum_seq");
      const row = await this.refresh(minimumSeq);
      return { result: "current", snapshot: this.snapshotOf(row) };
    } catch (error) {
      return failure(error);
    }
  }

  async holds({ head }: PermissionSnapshot): Promise<boolean> {
    try {
      const stored = await this.store.read();
      return stored !== undefined && sameHead(stored.head, head);
    } catch {
      return false;
    }
  }

  private snapshotOf(row: LocalLog): PermissionSnapshot {
    const { state } = row;
    invariant(state !== undefined);
    const shared = sharedWithHistory(row);
    const snapshot: PermissionSnapshot = {
      head: { ...row.head },
      anchor: row.anchor.slice(),
      clients: clientView(state, this.options.api.protocol === 2),
      pending: structuredClone(state.pending),
      secrets: new Set(state.secrets),
      ...bunkerView(row, state),
      ...(this.checkWritable(row) ? {} : { writeBlocked: "update_required" as const }),
      permissionsV2(client) {
        const policy = state.clients.get(client);
        return policy === undefined ? undefined : structuredClone(permissionsForShared(policy));
      },
      ...(shared === undefined ? {} : { shared }),
      ...membership(row),
      ...positions(state),
      successorOf: (after) => successorIn(row, after),
      currentRequest(client, requestId) {
        const request = currentRequest(state, { client, requestId });
        return request === undefined
          ? undefined
          : structuredClone({
              original: withoutSecret(request.original),
              currentJobId: request.currentJobId,
              previousJobIds: request.previousJobIds,
              ...(request.consumedSecret === undefined
                ? {}
                : { consumedSecret: request.consumedSecret }),
              narrowed: narrowedSinceDecision(state, request),
            });
      },
    };
    this.snapshots.set(snapshot, row);
    return snapshot;
  }

  diagnostic(): PermissionLogDiagnostic | undefined {
    return this.stopped === undefined ? undefined : structuredClone(this.stopped);
  }

  private checkWritable(row: LocalLog): boolean {
    try {
      writableCheckpointVersion(this.options.api.protocol, row);
      return true;
    } catch (error) {
      if (error !== updateRequired) throw error;
      this.recordStop(error);
      return false;
    }
  }

  private recordStop(error: unknown): void {
    const result = failure(error);
    if (result.result !== "unavailable") return;
    const { api, accountId } = this.options;
    this.stopped = {
      origin: api.origin,
      accountId,
      protocol: api.protocol,
      reason:
        error instanceof ApiFailure && error.code === "protocol_mismatch"
          ? error.code
          : result.reason,
      at: Date.now(),
      // 再登録の案内では、保存済みの head（復旧の範囲の内）を照合情報にしない（キットは範囲の内の head を拒否する）。
      ...(this.lastSaved === undefined || result.reason === "reregister"
        ? {}
        : { verifiedHead: { ...this.lastSaved } }),
    };
  }

  async appendDecision(after: PermissionSnapshot, decision: LogDecision): Promise<AppendResult> {
    try {
      requireRequest(
        isDecision(decision, this.options.api.protocol) && !Object.hasOwn(decision, "v"),
        "decision",
      );
      if (decision.kind === "confirm" || decision.kind === "cancel") {
        const pending = this.snapshots.get(after)?.state?.pending.get(decision.jobId)?.record;
        requireRequest(pending?.kind !== "decision" || pending.outbound === undefined, "decision");
      }
      if (decision.kind === "confirm" && this.options.api.protocol === 2) {
        await this.store.assertActive();
        await confirmSharedGrant(
          this.options.api,
          this.snapshots.get(after)?.state,
          decision.jobId,
        );
      }
      return await this.append(after, decision);
    } catch (error) {
      return this.writeFailure(error);
    }
  }

  reconcileOutbound(): Promise<void> {
    return reconcileAtHead(
      this.options.api,
      () => this.refresh(0),
      (row, decision) => this.appendRow(row, decision),
    );
  }

  async appendApproval(
    after: PermissionSnapshot,
    record: Parameters<NonNullable<PermissionLog["appendApproval"]>>[1],
  ): Promise<AppendResult> {
    try {
      requireRequest(
        this.options.api.protocol === 2 && isApprovalRecord({ ...record }, 2),
        "decision",
      );
      return await this.append(after, record);
    } catch (error) {
      return this.writeFailure(error);
    }
  }

  async issueBunkerSecret(
    after: PermissionSnapshot,
    scope?: PermissionsV2,
  ): Promise<IssueSecretResult> {
    try {
      const { api, wasm } = this.options;
      requireRequest((scope !== undefined) === (api.protocol === 2), "decision");
      const secret = wasm.newCandidate();
      // The clocks may have moved since the last reading, so the end of the URI counts from a new one.
      const scoped =
        scope === undefined
          ? {}
          : { permissionsV2: scope, expiresAt: bunkerDeadline(api, await api.server()) };
      const reply = await this.append(after, {
        kind: "issue_secret",
        secret,
        ...scoped,
      });
      return reply.result === "appended" ? { ...reply, secret } : reply;
    } catch (error) {
      return this.writeFailure(error);
    }
  }

  async cancelBunkerSecret(after: PermissionSnapshot, secret: string): Promise<AppendResult> {
    try {
      requireRequest(this.options.api.protocol === 2, "decision");
      return await this.append(after, { kind: "cancel_secret", secret });
    } catch (error) {
      return this.writeFailure(error);
    }
  }

  async rotateEpoch(memberVersion: number, recoveryGrant?: Uint8Array): Promise<RotateResult> {
    try {
      requireRequest(u64(memberVersion), "member_version");
      const row = await this.refresh(0);
      if (row.state === undefined) throw noKeys;
      const reply = await rotate(this.options, this.store, row, memberVersion, recoveryGrant);
      if (reply.result === "published") {
        const updated = await this.refresh(reply.head.seq);
        const verified = updated.entries.get(reply.head.seq);
        invariant(verified?.kind === "checkpoint" && sameHead(verified.head, reply.head));
      }
      return reply;
    } catch (error) {
      return this.writeFailure(error);
    }
  }

  private writeFailure(error: unknown): ReturnType<typeof failure> {
    // A confirmed mismatch has a distinct UI/SW action and a known rejection.
    if (error instanceof SyncRulesMismatch) {
      this.recordStop(error);
      throw error;
    }
    return failure(error);
  }

  private async refresh(minimumSeq: number): Promise<LocalLog> {
    try {
      const row = await this.readAndSave(minimumSeq);
      this.stopped = undefined;
      return row;
    } catch (error) {
      const cause = await this.confirmProtocol(error);
      this.recordStop(cause);
      throw cause;
    }
  }

  /**
   * サーバは版の違う `/v1/sync/*` を `unavailable` で拒む（I6 1a）。ページや SW の起動後にサーバの版が
   * 切り替わると、読取りは `GET /v1/server` を通らない。`unavailable` のときだけ版を照合し、違うと確かめた
   * 場合に限り、理由を通信ではなく更新（`protocol_mismatch`）にする（L118 の L3、L73）。照合できなければ元のまま。
   */
  private async confirmProtocol(error: unknown): Promise<unknown> {
    if (!(error instanceof ApiFailure) || error.code !== "unavailable") return error;
    try {
      await this.options.api.server();
      return error;
    } catch (checked) {
      return checked instanceof ApiFailure && checked.code === "protocol_mismatch"
        ? checked
        : error;
    }
  }

  private async readAndSave(minimumSeq: number): Promise<LocalLog> {
    const { store, options } = this;
    await store.assertActive();
    // A service worker and a page can move the same device's head concurrently.
    /* oxlint-disable eslint/no-await-in-loop */
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const previous = await store.read();
      // 最初の行は、アンカーが公開済みの復旧の H+1 ならその ID を持つ（L150。通常の追加で入った端末）。
      const row = previous ?? (await firstReadLog(options, this.anchor));
      const previousHead = previous?.head;
      this.lastSaved = previousHead;
      await readLatest(options, row, minimumSeq);
      if (row.state === undefined) throw noKeys;
      if (await store.save(previousHead, row)) {
        this.lastSaved = row.head;
        return row;
      }
    }
    /* oxlint-enable eslint/no-await-in-loop */
    throw new ApiFailure("storage_failed");
  }

  private append(after: PermissionSnapshot, decision: LogRecord): Promise<AppendResult> {
    const row = this.snapshots.get(after);
    requireRequest(row?.state !== undefined, "snapshot");
    return this.appendRow(row, decision);
  }

  private async appendRow(row: LocalLog, decision: LogRecord): Promise<AppendResult> {
    const { direct, store } = this;
    requireRequest(row.state !== undefined, "snapshot");
    if (direct) {
      // SW のジョブ（版 2）は、判断したばかりのログの後へ送る。サーバで進んでいればサーバが断るので、送る前には読み直さない。
      // この端末のページや別の SW が確かめて保存した、より新しい行だけは、サーバに頼らずここで見る。
      const stored = await store.read();
      if (stored === undefined || !sameHead(stored.head, row.head))
        return { result: "behind", head: stored?.head.seq ?? row.head.seq };
    } else await store.assertActive();
    const latest = direct ? row : await this.refresh(row.head.seq);
    if (!this.checkWritable(latest)) throw updateRequired;
    // 送る直前の読み直しで、呼び手の行と別の復旧を確かめた（R-c で H+1 を越えた）: 古い行では送らず、読み直させる。
    if (!sameRepair(row, latest)) return { result: "behind", head: latest.head.seq };
    writableCheckpointVersion(this.options.api.protocol, row);
    const prepared = this.prepareAppend(row, row.state, decision);
    if (!prepared) return { result: "invalid_secret" };
    const { body, tags } = prepared;
    const reply = await this.options.api.request<AppendSyncReply>("POST", "/v1/sync/records", body);
    switch (reply.result) {
      case "appended":
        invariant(row.epoch > 0 && u64(reply.seq) && reply.seq === row.head.seq + 1);
        return this.confirmed(reply.seq, decision, tags);
      case "behind":
        invariant(u64(reply.head) && reply.head >= row.head.seq);
        return { result: "behind", head: reply.head };
      case "rotation_required":
        invariant(u64(reply.member_version));
        if (direct) {
          // 送る前に読み直さないので、新しい世代（端末の失効や復旧の後）がもう公開されていても、古い世代で送ってこの答えになる。
          // ログが進んでいれば、呼び手に読み直して判断し直させる。
          const { head } = await this.refresh(row.head.seq);
          if (head.seq !== row.head.seq) return { result: "behind", head: head.seq };
        }
        return { result: "rotation_required", member_version: reply.member_version };
      case "tag_taken": {
        invariant(u64(reply.seq) && reply.seq > 0);
        const updated = await this.refresh(reply.seq);
        const entry = updated.entries.get(reply.seq) ?? row.entries.get(reply.seq);
        const collision = entry && collisionAt(entry, tags);
        invariant(collision !== undefined);
        return { result: "tag_taken", seq: reply.seq, collision };
      }
      default:
        throw new Error("unknown append result");
    }
  }

  /** Reads the log back: the server's word alone does not prove that this very record is at that position. */
  private async confirmed(
    seq: number,
    decision: LogRecord,
    tags: string[],
  ): Promise<Extract<AppendResult, { result: "appended" }>> {
    const updated = await this.refresh(seq);
    const entry = updated.entries.get(seq);
    invariant(
      entry?.kind === "record" &&
        collisionAt(entry, tags) !== undefined &&
        JSON.stringify(entry.record) === JSON.stringify(decision),
    );
    if (!this.direct) return { result: "appended", seq };
    const snapshot = this.snapshotOf(updated);
    return {
      result: "appended",
      seq,
      ...(snapshot.writeBlocked === undefined ? { snapshot } : {}),
    };
  }

  private prepareAppend(
    row: LocalLog,
    state: NonNullable<LocalLog["state"]>,
    decision: LogRecord,
  ): { body: AppendSyncRecord; tags: string[] } | undefined {
    const { api, wasm, key, accountId } = this.options;
    // The server needs a valid envelope to answer rotation_required before epoch 1.
    invariant(row.wrap !== undefined || row.epoch === 0);
    const keys =
      row.wrap === undefined
        ? wasm.EpochKeys.generate(accountId, 1n)
        : wasm.openWrap(key, accountId, row.wrap);
    try {
      return this.sealAppend(row, state, decision, keys, api.now());
    } finally {
      keys.free();
    }
  }

  private sealAppend(
    row: LocalLog,
    state: NonNullable<LocalLog["state"]>,
    decision: LogRecord,
    keys: Parameters<typeof recordTags>[0],
    createdAt: number,
  ): { body: AppendSyncRecord; tags: string[] } | undefined {
    const { wasm, key } = this.options;
    const version = this.options.api.protocol;
    const rules = currentSyncRules();
    const rulesId = version === rules.api_protocol ? rules.rules_id : undefined;
    const { plaintext, tags } = payload(keys, decision, version);
    try {
      const matched = [...row.entries.values()].some(
        (entry) => collisionAt(entry, tags) !== undefined,
      );
      if (!validAppend(state, decision, plaintext.length, matched, rulesId)) return undefined;
      if (!matched)
        validateFold(state, decision, row.head.seq + 1, createdAt, key.publicKey, version, rulesId);
      const body: AppendSyncRecord = {
        op_id: wasm.newCandidate(),
        record: wasm.sealRecord(
          key,
          keys,
          {
            after: row.head,
            created_at: createdAt,
            unique_tags: tags,
            ...(rulesId === undefined ? {} : { rules_id: rulesId }),
          },
          plaintext,
        ),
        ...(version === 2 && suppressPush(decision) ? { suppress_push: true } : {}),
      };
      return { body, tags };
    } finally {
      plaintext.fill(0);
    }
  }
}

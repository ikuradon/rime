/* oxlint-disable eslint/max-classes-per-file -- Settings entry points distinguish deferred work from an unknown append. */
import type { SyncHead } from "@rime/api-types";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import type { Collision, LogDecision, PermissionLog, PermissionSnapshot } from "../sync/index.ts";
import { PermissionLogStopped } from "../sync/failure.ts";
import type { PendingLogout } from "./client-logout.ts";
export { PermissionLogStopped };

type PendingStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

/** 設定画面から行うクライアントの操作（設計書 4.4.5〜4.4.7）。 */
export interface ClientSettings {
  api: ApiClient;
  log: PermissionLog;
  accountId: string;
  signerKey: string;
  /** 中断した設定操作を残す保存先。画面では localStorage。 */
  pending?: PendingStorage;
  /** 設定からの承認の写しを進める排他の Web Lock。画面では navigator.locks（試験で、別のロックの範囲を作る）。 */
  locks?: Pick<LockManager, "request">;
  active?: () => boolean;
  onDisplacedLogout?(client: string): void;
  /** 保存済みの一件は、写しの鍵より先に対象の鍵を取る。 */
  resume?<T>(client: string, work: (scoped: ClientSettings) => Promise<T>): Promise<T>;
  section?: {
    client: string;
    fixedHead?: SyncHead;
    beforeSession(client: string): Promise<void>;
    logout(op: PendingLogout): void;
    /**
     * 結果の出た新しい接続を片付ける（確定か取り消しを書く）。利用者の操作ではなく、アプリの次の依頼がするのと同じこと
     * なので、写しは作らず、区間の外のログに書く。区間のログは、確定と取り消しを今も通さない。次の依頼と同じく、ほかの
     * アプリの `nostrconnect://` の接続も、そのアプリ自身の証拠だけで片付くことがある。
     * 返すのは、このアプリの接続のうち、サーバが答えたのに片付いていなかったものの job ID。その回は、前の許可を土台に
     * 書いてはいけない。サーバに結果を聞けなければ、その失敗を投げる。
     */
    settleConnections(): Promise<string[]>;
  };
}

export class ClientDeferred extends Error {
  constructor(readonly reason?: "local" | "other" | "stale") {
    super("client operation deferred");
  }
}

export function resumeClient<T>(
  settings: ClientSettings,
  client: string,
  work: (scoped: ClientSettings) => Promise<T>,
): Promise<T> {
  if (settings.section !== undefined) {
    if (settings.section.client !== client) return Promise.reject(new ApiFailure("forbidden"));
    return work(settings);
  }
  return settings.resume === undefined ? work(settings) : settings.resume(client, work);
}

const MAX_ATTEMPTS = 4;

/**
 * 追記を送ったが、確定したか分からない（code は従来どおり unavailable）。読めずに送らなかったときは使わない。
 * `snapshot` は、送ったときの検証済みのスナップショット（その head が sentHead。条件つきの追記が着くのは、その厳密な
 * 後続 sentHead.seq + 1 だけ。設計 5.1.1 の F3）。
 */
export class AppendUnknown extends ApiFailure {
  constructor(readonly snapshot: PermissionSnapshot) {
    super("unavailable");
  }

  get sentHead(): SyncHead {
    return { seq: this.snapshot.head.seq, hash: this.snapshot.head.hash };
  }
}

/**
 * 権限ログへの追記。head が進んでいたら（behind）読み直して数回やり直す。
 * 返り値は、この記録が確定した位置（seq。同じ内容がすでに確定していたらその位置）。
 * `shouldAppend` が書かないと決めたときは undefined。
 */
export async function append(
  settings: ClientSettings,
  decision: LogDecision,
  shouldAppend?: (snapshot: PermissionSnapshot) => Promise<boolean>,
): Promise<number | undefined> {
  /* oxlint-disable eslint/no-await-in-loop */
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const snapshot = await snapshotOf(settings.log, true);
    const fixed = settings.section?.fixedHead;
    if (
      fixed !== undefined &&
      (fixed.seq !== snapshot.head.seq || fixed.hash !== snapshot.head.hash)
    )
      break;
    if (shouldAppend !== undefined && !(await shouldAppend(snapshot))) return undefined;
    const reply = await settings.log.appendDecision(snapshot, decision);
    if (reply.result === "appended") return reply.seq;
    // 同じ内容の記録がすでに確定している（確定のあとで中断した）なら、完了として扱う。別の内容は衝突のまま。
    if (reply.result === "tag_taken" && sameDecision(reply.collision, decision)) return reply.seq;
    // 送ったあとの unavailable は、サーバで確定したか分からない（応答や H + 1 の読み直しを失った）。
    if (reply.result === "unavailable") throw new AppendUnknown(snapshot);
    if (reply.result !== "behind" || fixed !== undefined) break;
  }
  /* oxlint-enable eslint/no-await-in-loop */
  throw new ApiFailure("conflict");
}

export function sameDecision(collision: Collision, decision: LogDecision): boolean {
  const taken = collision.kind === "record" ? collision.record : undefined;
  if (
    taken === undefined ||
    !("operationId" in taken) ||
    !("operationId" in decision) ||
    taken.kind !== decision.kind ||
    taken.operationId !== decision.operationId
  )
    return false;
  if (taken.kind === "restrict" && decision.kind === "restrict")
    return taken.client === decision.client && taken.effect.kind === decision.effect.kind;
  return true;
}

export async function snapshotOf(
  log: PermissionLog,
  forWrite = false,
): Promise<PermissionSnapshot> {
  const result = await log.catchUp();
  if (result.result === "unavailable")
    throw new PermissionLogStopped(log.diagnostic?.()?.reason ?? result.reason);
  if (result.result !== "current") throw new ApiFailure("unavailable");
  if (forWrite && result.snapshot.writeBlocked !== undefined)
    throw new PermissionLogStopped(result.snapshot.writeBlocked);
  return result.snapshot;
}

export function pendingStorage(settings: ClientSettings): PendingStorage {
  return settings.pending ?? localStorage;
}

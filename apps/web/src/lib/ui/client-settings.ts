import { ApiFailure, type ApiClient } from "../api/index.ts";
import type {
  AppendResult,
  Collision,
  LogDecision,
  PermissionLog,
  PermissionSnapshot,
} from "../sync/index.ts";

type PendingStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

/** 設定画面から行うクライアントの操作（設計書 4.4.5〜4.4.7）。 */
export interface ClientSettings {
  api: ApiClient;
  log: PermissionLog;
  accountId: string;
  signerKey: string;
  /** 中断した設定操作を残す保存先。画面では localStorage。 */
  pending?: PendingStorage;
}

const MAX_ATTEMPTS = 4;

/**
 * 追記を送ったが、結果が分からない（応答、または追記のあとの照合を失った。サーバで確定したかもしれない）。
 * `sent` は、その追記を送ったときのスナップショット（追記は、その head に条件付き）。
 * `append` がこれ以外で失敗したときは、記録は書かれていない（送る前に止まった、またははっきり断られた）。
 */
export class AppendUnknown extends ApiFailure {
  constructor(readonly sent: PermissionSnapshot) {
    super("unavailable");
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
    const snapshot = await snapshotOf(settings.log);
    if (shouldAppend !== undefined && !(await shouldAppend(snapshot))) return undefined;
    let reply: AppendResult;
    try {
      reply = await settings.log.appendDecision(snapshot, decision);
    } catch {
      throw new AppendUnknown(snapshot);
    }
    if (reply.result === "appended") return reply.seq;
    // 同じ内容の記録がすでに確定している（確定のあとで中断した）なら、完了として扱う。別の内容は衝突のまま。
    if (reply.result === "tag_taken" && sameDecision(reply.collision, decision)) return reply.seq;
    if (reply.result === "unavailable") throw new AppendUnknown(snapshot);
    if (reply.result !== "behind") break;
  }
  /* oxlint-enable eslint/no-await-in-loop */
  throw new ApiFailure("conflict");
}

/**
 * 結果の分からない追記（`AppendUnknown`）が確定したかを、ログで確かめる（I3b-2t+ の L-a・L-c、L73）。
 * 同じ記録（同じ operationId ＝ 同じ一意のタグ）を、送ったときと同じスナップショットに送り直す。
 * 追記はそのスナップショットの head に条件付きで、サーバは一意のタグを head より先に照合する（rime-server の append_sync）:
 * - tag_taken（同じ記録）: 確定していた。その位置を返す。
 * - behind: タグは無く、head はもう進んでいる。元の追記は確定していないし、これからも確定し得ない（同じ head に条件付きのため）。
 * - appended: head が動いていなかった。元の追記と同じ位置・同じ条件（同じログで照合済み）で、いま確定した。
 * そのほか（届かない・世代の切り替え・読めない）は、確かめられない。
 */
export async function recheck(
  settings: ClientSettings,
  failure: AppendUnknown,
  decision: LogDecision,
): Promise<{ recorded: true; seq: number } | { recorded: false } | undefined> {
  let reply: AppendResult;
  try {
    reply = await settings.log.appendDecision(failure.sent, decision);
  } catch {
    return undefined;
  }
  if (reply.result === "appended") return { recorded: true, seq: reply.seq };
  if (reply.result === "tag_taken")
    return sameDecision(reply.collision, decision)
      ? { recorded: true, seq: reply.seq }
      : { recorded: false };
  if (reply.result === "behind") return { recorded: false };
  return undefined;
}

function sameDecision(collision: Collision, decision: LogDecision): boolean {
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

export async function snapshotOf(log: PermissionLog): Promise<PermissionSnapshot> {
  const result = await log.catchUp();
  if (result.result !== "current") throw new ApiFailure("unavailable");
  return result.snapshot;
}

export function pendingStorage(settings: ClientSettings): PendingStorage {
  return settings.pending ?? localStorage;
}

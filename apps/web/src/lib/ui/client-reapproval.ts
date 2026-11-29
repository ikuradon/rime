import type { PermissionSnapshot } from "../sync/index.ts";
import { loadPending, type PendingApproval } from "./client-pending.ts";
import { snapshotOf, type ClientSettings } from "./client-settings.ts";

/*
 * 2 段の縮小の承認し直し（I3b-2t）の、保存と結果の確かめ方。画面は、自分の操作について検証できた事実だけを言い切る:
 * 検証できないときは「確認できていない」と言い、続ける操作を残す。ほかの操作の結果（いまの権限の集合）で穴埋めしない。
 */

/**
 * 2 段の縮小の承認し直し（自分の revoke の確定位置 `narrowedAt` に結び付いた保留）が、再開を待っているか。
 * 同じアプリの別の承認し直しとは、`narrowedAt` で見分ける。
 */
export function reapprovalPending(
  settings: ClientSettings,
  client: string,
  narrowedAt: number,
): boolean {
  return savedReapproval(settings, client, narrowedAt) !== undefined;
}

function savedReapproval(
  settings: ClientSettings,
  client: string,
  narrowedAt: number,
): PendingApproval | undefined {
  return loadPending(settings).find(
    (op) => op.client === client && op.shown?.narrowedAt === narrowedAt,
  );
}

/** 保存してある 2 段の縮小の承認し直し（開き直したページが、どのアプリの操作かを復元する、M3）。 */
export function savedNarrowings(
  settings: ClientSettings,
): { client: string; narrowedAt: number }[] {
  return loadPending(settings).flatMap((op) =>
    op.shown?.narrowedAt === undefined
      ? []
      : [{ client: op.client, narrowedAt: op.shown.narrowedAt }],
  );
}

/**
 * 保存してある承認し直しの、いまの状態（M1）。言い切れるのは検証できたことだけ:
 * - provisional: 最新の検証済みログに、この操作の仮の記録が未解決のまま残る（確定していない＝残す許可は止まっている）。
 * - unconfirmed: 保存はあるが、仮の記録だけとは確かめられない（確定を書いたが結果を照合できなかった、ログを読めない）。
 * - none: 保存が無い。
 */
export async function reapprovalStatus(
  settings: ClientSettings,
  client: string,
  narrowedAt: number,
): Promise<"provisional" | "unconfirmed" | "none"> {
  const op = savedReapproval(settings, client, narrowedAt);
  if (op === undefined) return "none";
  try {
    const snapshot = await snapshotOf(settings.log);
    return snapshot.pending.has(op.operationId) ? "provisional" : "unconfirmed";
  } catch {
    return "unconfirmed";
  }
}

/**
 * 承認し直しの結果を、この操作の記録から確かめられなかった（M2）。成功とも取り消しとも言わない。
 * 仮の記録はもう解決しているので、保存は消す（再開しても同じ照合しかできない）。
 */
export class ApprovalUnconfirmed extends Error {
  constructor(readonly operationId: string) {
    super("approval outcome unconfirmed");
  }
}

/**
 * 仮の記録がもう解決していた（自分の確定の応答や照合を失った、別のタブが同じ保留を片付けた）ときの結果（M2）。
 * confirmed と言えるのは、この操作の確定を検証済みのログで確かめたときだけ: 接続の位置がこの操作の仮の記録の位置
 * （その位置で接続を書くのは、この operationId の confirm_session で投影が付与を適用したときだけ）で、2 段の縮小なら
 * 自分の revoke の位置（narrowedAt）より新しい狭める記録も無い。いまの権限の集合との一致では confirmed にしない。
 * 接続の位置がそれより前なら、この操作は効いていない（取り消し・不適用）＝ not_applied。後なら（別の接続・切断・
 * block）、あるいは位置を持たない古い保存なら、もう確かめられない＝ unconfirmed。
 */
export function resolvedOutcome(
  snapshot: PermissionSnapshot,
  op: PendingApproval,
): "confirmed" | "not_applied" | "unconfirmed" {
  const connection = snapshot.connectionSeq?.(op.client);
  const at = op.provisionalSeq;
  if (connection === undefined || at === undefined) return "unconfirmed";
  if (connection < at) return "not_applied";
  const narrowedAt = op.shown?.narrowedAt;
  return connection === at &&
    (narrowedAt === undefined || (snapshot.lastNarrowing?.(op.client) ?? 0) <= narrowedAt)
    ? "confirmed"
    : "unconfirmed";
}

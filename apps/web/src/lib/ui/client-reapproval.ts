// oxlint-disable eslint/max-classes-per-file -- この操作の結果の二つの種類（未確認・停止）を、同じ規則の隣に置く
import { ApiFailure } from "../api/index.ts";
import type { PermissionSnapshot } from "../sync/index.ts";
import { clearPending, loadPending, savePending, type PendingApproval } from "./client-pending.ts";
import { snapshotOf, type ClientSettings } from "./client-settings.ts";
import { unchangedSince } from "./kind-grants.ts";

/*
 * 2 段の縮小の承認し直し（I3b-2t）の、保存と結果の確かめ方。画面は「この操作の結果」と「この許可の今の効力」を分け、
 * どちらも検証できた根拠からだけ言い切る。記録や保存が「無い」ことを、未適用・停止の根拠にしない。
 * ほかの操作の結果（いまの権限の集合）で穴埋めしない。
 */

/** 保存してある 2 段の縮小の承認し直し（開き直したページが、どの操作かを復元する、M3）。 */
export function savedNarrowings(settings: ClientSettings): PendingApproval[] {
  return loadPending(settings).filter((op) => op.shown?.narrowedAt !== undefined);
}

/**
 * 承認し直しの結果を、この操作の記録から確かめられなかった（M2）。成功とも取り消しとも言わない。
 * 仮の記録はもう解決していて、そのあとに別の接続などがあったので、再開しても同じ照合しかできない。
 */
export class ApprovalUnconfirmed extends Error {
  constructor(readonly operationId: string) {
    super("approval outcome unconfirmed");
  }
}

/**
 * この操作の承認し直しは効いていない、と明示的に確かめた（M2a）: 自分で取り消し（cancel_session）を書いた、
 * 接続の位置からこの操作が適用されていないと確かめた、サーバが StartSessionRequest をはっきり拒否した。
 * 停止を言い切ってよいのは、これだけ。code はそのまま（画面の文言は従来どおり conflict などで出す）。
 */
export class ApprovalStopped extends ApiFailure {}

/**
 * 仮の記録がもう解決していたときの結果（M2）。confirmed と言えるのは、この操作の確定を検証済みのログで確かめたときだけ:
 * 接続の位置がこの操作の仮の記録の位置（その位置で接続を書くのは、この operationId の confirm_session で投影が付与を
 * 適用したときだけ）で、2 段の縮小なら自分の revoke の位置（narrowedAt）より新しい狭める記録も無い。
 * 接続の位置がそれより前なら、この操作は効いていない＝ not_applied。後なら（別の接続・切断・block）、
 * あるいは位置を持たない古い保存なら、もう確かめられない＝ unconfirmed。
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

/**
 * 2 段の縮小の承認し直しの結果（この操作について）:
 * - reapproved: この操作の確定を、検証済みのログで確かめた。
 * - paused: 同じ検証済みのスナップショットで、この操作の仮の記録が未解決で、かつ自分の revoke のあとの空の許可と
 *   同じ接続の位置が保たれていると確かめた（残す許可は、いまも止まっている）。続けられる。
 * - unconfirmed: この操作の承認し直しは未確定、または結果を確かめられない（許可の今の効力は一覧で見る）。続けられる。
 * - stopped: この操作は効いていないと明示的に確かめた（`ApprovalStopped`）。
 * - unknown: 仮の記録は解決したが、この操作の確定かを、もう確かめられない（続けても同じ照合しかできない）。
 */
export type ReapprovalState = "reapproved" | "paused" | "unconfirmed" | "stopped" | "unknown";

/**
 * 手元の操作（operationId・provisionalSeq・表示の時点）と、確定の失敗から、この操作の結果を決める（M1a・M2a）。
 * 保存（localStorage）の有無は根拠にしない: 別のタブが同じ操作を終えて保存を消していても、この操作の確定を
 * 検証できれば reapproved。確かめ直せる結果（未解決・照合できない）なら、保存を戻して再開の手段を残す。
 */
export async function reapprovalOutcome(
  settings: ClientSettings,
  op: PendingApproval,
  failure?: unknown,
): Promise<ReapprovalState> {
  if (failure instanceof ApprovalStopped) return "stopped";
  const keep = (state: "paused" | "unconfirmed"): ReapprovalState => {
    if (!loadPending(settings).some((saved) => saved.operationId === op.operationId))
      savePending(settings, op);
    return state;
  };
  let snapshot: PermissionSnapshot;
  try {
    snapshot = await snapshotOf(settings.log);
  } catch {
    return keep("unconfirmed");
  }
  if (snapshot.pending.has(op.operationId))
    return keep(
      op.shown !== undefined && unchangedSince(snapshot, op.client, op.shown)
        ? "paused"
        : "unconfirmed",
    );
  const outcome = resolvedOutcome(snapshot, op);
  clearPending(settings, op.operationId);
  if (outcome === "confirmed") return "reapproved";
  return outcome === "not_applied" ? "stopped" : "unknown";
}

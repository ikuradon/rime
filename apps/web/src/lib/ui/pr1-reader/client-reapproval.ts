// oxlint-disable eslint/max-classes-per-file -- この操作の結果の種類（未確認・取り消しの途中・停止など）を、同じ規則の隣に置く
/*
 * 試験用の固定の写し: PR-1（PR #108、`d4d84ce`）の読み手（`apps/web/src/lib/ui/client-reapproval.ts`）。製品からは import しない。
 * PR-1 と PR-2 の写しの共存（設計 5.1.1 の R5）を、配備済みの旧い読み手の振る舞いで確かめるために、そのまま置く。
 */
import { ApiFailure } from "../../api/index.ts";
import type { PermissionSnapshot } from "../../sync/index.ts";
import {
  hasNewer,
  loadPending,
  pickCopy,
  readCopy,
  removeCopy,
  withApprovalLock,
  writeCopy,
  type CancelReason,
  type PendingApproval,
} from "./client-pending.ts";
import { snapshotOf, type ClientSettings } from "./client-settings.ts";
import { unchangedSince } from "../kind-grants.ts";

/*
 * 設定からの承認の、この操作の結果の確かめ方（設計 5.1.1 の R1。L73）。画面は「この操作の結果」と「この許可の今の
 * 効力」を分け、どちらも検証できた根拠からだけ言い切る。
 * 「止まった」（この操作で許可は付与されない）と言うのは、権限ログで次のどちらかを確かめたときだけ。
 * - (a) この写しが、X が未解決な head H に、cancel_session(X) を条件つきで追記し、その確定（H + 1 の読み直し、または
 *   H + 1 にある同じ内容の tag_taken）を確かめた。
 * - (b) 由来の分かる P について、同じ検証済みのスナップショットで、head が P 以上、X が未解決でない、接続の位置が P より前。
 * サーバの拒否（conflict を含む）、取り消しの追記の失敗、記録や保存が無いこと、欠けた値・読み取りの失敗は根拠にしない。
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

/** R1 の証拠で、この操作は付与しないまま解決したと確かめた。停止を言い切ってよいのは、これだけ。 */
export class ApprovalStopped extends ApiFailure {
  constructor(readonly operationId: string) {
    super("conflict");
  }
}

/**
 * cancel の段階で、取り消しの確定をまだ確かめていない（R4・R5）。`op` は cancel の段階のメモリの写し（保存が書けなくても
 * 取り消しを続けられる）。`residue`: 保存の上書きも削除もできず、古い写しが残り得る。
 */
export class CancelPending extends Error {
  constructor(
    readonly op: PendingApproval,
    readonly reason: CancelReason,
    readonly residue: boolean,
    readonly failure?: unknown,
  ) {
    super("cancel not yet confirmed");
  }
}

/** この読み手の知らない新しい版の写しがある操作。触らない（「新しい版のページで続けてください」）。 */
export class ApprovalNewer extends Error {
  constructor(readonly operationId: string) {
    super("approval copy of a newer version");
  }
}

/** 旧い confirm の写しの、ログ専用の移行を証明できなかった。確定へ進めず、未確認の写しとして残す（R5）。 */
export class ApprovalUnverified extends Error {
  constructor(readonly operationId: string) {
    super("legacy approval copy not verified by the log");
  }
}

/**
 * 仮記録（approve_session）の追記の結果が分からない（送ったが、確定したか確かめられない）。P は分からないので、
 * 送る前に止めた（not_written）とは言わず、確かめられない（unknown）とする（L73）。仮記録の有無を突き止めるのは PR-2。
 */
export class ProvisionalUnknown extends Error {
  constructor(
    readonly operationId: string,
    readonly failure: unknown,
  ) {
    super("provisional record outcome unknown");
  }
}

/**
 * 安全上限（R3）までの残りが短い行を見せていた。仮記録を書かずに、一覧を取り直して決め直してもらう。
 */
export class ApprovalBasisStale extends Error {
  constructor() {
    super("the shown client row is too old to start an approval");
  }
}

/**
 * X が未解決でないスナップショットでの、この操作の結果（R1(b) と確定の判定）。P の由来が分からない、P より前の head、
 * 接続の位置が無いなら、確かめられない（unconfirmed）。
 * confirmed: 接続の位置が P（その位置で接続を書くのは、この operationId の確定で投影が付与を適用したときだけ）で、
 * 2 段の縮小なら自分の revoke の位置（narrowedAt）より新しい狭める記録も無い。
 */
export function resolvedOutcome(
  snapshot: PermissionSnapshot,
  op: PendingApproval,
): "confirmed" | "not_applied" | "unconfirmed" {
  const at = op.provisionalSeq;
  if (op.provisionalFrom === undefined || at === undefined || snapshot.head.seq < at)
    return "unconfirmed";
  if (snapshot.pending.has(op.operationId)) return "unconfirmed";
  const connection = snapshot.connectionSeq?.(op.client);
  if (connection === undefined) return "unconfirmed";
  if (connection < at) return "not_applied";
  const narrowedAt = op.shown?.narrowedAt;
  return connection === at &&
    (narrowedAt === undefined || (snapshot.lastNarrowing?.(op.client) ?? 0) <= narrowedAt)
    ? "confirmed"
    : "unconfirmed";
}

/**
 * 2 段の縮小の承認し直しの結果（この操作について。画面の表は設計 5.1.1）:
 * - reapproved: この操作の確定を、検証済みのログで確かめた。
 * - paused: 同じ検証済みのスナップショットで、この操作の仮の記録が未解決で、取り消したあとの空の許可が保たれている。
 * - unconfirmed: この操作の承認し直しは未確定（provisional・http・confirm）。続けられる。
 * - cancelling: cancel の段階（conflict を受けた、画面と変わっていた、端末の鍵が違う）。取り消しの確定は未確認。
 * - expired: cancel の段階（開始の要求の期限を過ぎた）。取り消しの確定は未確認。
 * - stopped: R1 の証拠で、この操作は付与しないまま解決したと確かめた。
 * - unknown: 仮の記録は解決したが、この操作の結果を確かめられない。
 * - not_written: 照合で、仮の記録を書く前に止めた（この操作は承認し直しをしていない）。
 * - newer: 新しい版の写しがある（触らない）。
 */
export type ReapprovalState =
  | "reapproved"
  | "paused"
  | "unconfirmed"
  | "cancelling"
  | "expired"
  | "stopped"
  | "unknown"
  | "not_written"
  | "newer";

/** 続ける操作（再開・取り消しを続ける）で、確かめ直せる様子。 */
export const RESUMABLE: ReadonlySet<ReapprovalState> = new Set([
  "paused",
  "unconfirmed",
  "cancelling",
  "expired",
]);

const cancelState = (reason: CancelReason | undefined): ReapprovalState =>
  reason === "expired" ? "expired" : "cancelling";

/**
 * 手元の操作と、続けたときの失敗から、この操作の結果を決める（M1a・M2a・R1）。保存（localStorage）の有無は根拠に
 * しない。確かめ直せる結果なら、保存が無いときだけ写しを書き戻して（段階は戻さない）、続ける手段を残す。
 */
export async function reapprovalOutcome(
  settings: ClientSettings,
  op: PendingApproval,
  failure?: unknown,
): Promise<ReapprovalState> {
  if (failure instanceof ApprovalStopped) return "stopped";
  if (failure instanceof CancelPending) return cancelState(failure.reason);
  if (failure instanceof ApprovalNewer) return "newer";
  if (failure instanceof ApprovalUnconfirmed) return "unknown";
  try {
    return await withApprovalLock(settings, op.client, () => checkOutcome(settings, op));
  } catch {
    return op.stage === "cancel" ? cancelState(op.cancelReason) : "unconfirmed";
  }
}

async function checkOutcome(
  settings: ClientSettings,
  memory: PendingApproval,
): Promise<ReapprovalState> {
  if (hasNewer(settings, memory.operationId)) return "newer";
  const stored = readCopy(settings, memory.operationId);
  const op = pickCopy(memory, stored);
  const keep = (state: ReapprovalState): ReapprovalState => {
    if (stored === undefined) writeCopy(settings, op);
    return state;
  };
  let snapshot: PermissionSnapshot;
  try {
    snapshot = await snapshotOf(settings.log);
  } catch {
    return keep(op.stage === "cancel" ? cancelState(op.cancelReason) : "unconfirmed");
  }
  if (snapshot.pending.has(op.operationId)) {
    if (op.stage === "cancel") return keep(cancelState(op.cancelReason));
    return keep(
      op.shown !== undefined && unchangedSince(snapshot, op.client, op.shown)
        ? "paused"
        : "unconfirmed",
    );
  }
  const outcome = resolvedOutcome(snapshot, op);
  removeCopy(settings, op.operationId);
  if (outcome === "confirmed") return "reapproved";
  return outcome === "not_applied" ? "stopped" : "unknown";
}

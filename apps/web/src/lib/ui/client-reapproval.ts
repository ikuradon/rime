// oxlint-disable eslint/max-classes-per-file -- この操作の結果の種類（未確認・停止・未記録）を、同じ規則の隣に置く
import { ApiFailure } from "../api/index.ts";
import type { LogDecision, PermissionSnapshot } from "../sync/index.ts";
import { clearPending, loadPending, savePending, type PendingApproval } from "./client-pending.ts";
import {
  append,
  AppendUnknown,
  recheck,
  snapshotOf,
  type ClientSettings,
} from "./client-settings.ts";
import { isV2, unchangedSince, type ShownGrant } from "./kind-grants.ts";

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
 * サーバがはっきり拒否した（この操作は効かない＝停止）が、仮の記録の取り消し（cancel_session）をまだ確かめていない
 * （N3、t198-2）。`op` は取り消しの段階の操作で、確かめるまでメモリにも持ち、再試行に渡す（保存が書けなくても続けられる）。
 * 承認の停止（この操作の結果）と、後始末が残っていること（残った作業）は別のこと。
 */
export class CancelPending extends ApprovalStopped {
  constructor(
    code: ApiFailure["code"],
    status: number | undefined,
    readonly op: PendingApproval,
  ) {
    super(code, status);
  }
}

/**
 * この操作の仮の記録（approve_session）は書かれていない、とログで確かめた（L-a）: 追記の結果が分からなかったが、
 * 同じ記録の送り直しで、タグが無く head が進んでいる（元の追記は確定し得ない）と確かめた。
 * この操作の承認し直しは行われていない。code は conflict（その間に別の記録が先に書かれた）。
 */
export class ApprovalNotRecorded extends ApiFailure {
  constructor() {
    super("conflict");
  }
}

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
 * - not_applied: この操作の承認し直しの記録（仮の記録）が書かれていないと確かめた（送る前に止まった、
 *   または結果の分からない追記をログで照合した、L-a。`ApprovalNotRecorded`）。
 * - unknown: 仮の記録は解決したが、この操作の確定かを、もう確かめられない（続けても同じ照合しかできない）。
 */
export type ReapprovalState =
  | "reapproved"
  | "paused"
  | "unconfirmed"
  | "stopped"
  | "not_applied"
  | "unknown";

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
  if (failure instanceof ApprovalNotRecorded) return "not_applied";
  // サーバがはっきり拒否した操作（N3）は、仮の記録の取り消しを書くまで保存を残す（再開が書く）。結果は停止。
  if (failure instanceof ApprovalStopped || op.stage === "cancel") return "stopped";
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
  // 仮の記録の追記の結果が分からない（L-a）: 未解決の仮の記録が無いことだけでは、書かれていないとも
  // 解決したとも言えない。再開（`resumeApprovals`）が同じ照合をして決める。
  if (op.stage === "provisional" && !(failure instanceof ApprovalUnconfirmed))
    return keep("unconfirmed");
  const outcome = resolvedOutcome(snapshot, op);
  clearPending(settings, op.operationId);
  if (outcome === "confirmed") return "reapproved";
  return outcome === "not_applied" ? "stopped" : "unknown";
}

/*
 * 仮の記録（approve_session）の追記があいまいに失敗したとき（I3b-2t+ の L-a）。記録の有無は、記録や保存が無いことからは
 * 決めず、ログで照合する（`recheck`）。照合できなければ provisional の段階で保存し、再開で照合し直す（`settleProvisional`）。
 */

/** この操作の仮の記録（approve_session）。保存した操作から、同じ記録（同じ operationId）を組み立て直す。 */
function provisionalOf(op: PendingApproval): LogDecision {
  const { client, operationId, expectedGeneration, kind, permissions } = op;
  return {
    kind: "approve_session",
    client,
    operationId,
    expectedGeneration,
    effect: isV2(permissions) ? { kind, permissionsV2: permissions } : { kind, permissions },
  };
}

/** 仮の記録・確定の追記の直前の照合: 画面に出した権限・接続・狭める位置のままか（無ければ照合しない）。 */
function guardOf(
  client: string,
  shown: ShownGrant | undefined,
): ((snapshot: PermissionSnapshot) => Promise<boolean>) | undefined {
  return shown === undefined
    ? undefined
    : (snapshot) =>
        unchangedSince(snapshot, client, shown)
          ? Promise.resolve(true)
          : Promise.reject(new ApiFailure("conflict"));
}

/**
 * 未解決の仮の記録が無いとき、同じ記録を書いてよいか（t198・t198-2）。最新のログの head が、送った時点の検証済みの
 * head（位置と hash）と同じときだけ: ログに何も足されていないので、位置・判断の基準・世代は元の追記と同じ（次の世代の
 * チェックポイントも head を進める）。元の記録が確定していれば、一意のタグで同じ位置が返る。head が進んでいれば
 * 書かない（再判断を求める）。境目は検証済みの世代（epoch）を示さず、memberVersion は同じメンバー版の次の世代を
 * 区別できない（不明どうしも一致する）ので、同じ世代と証明できない。送った時点の head の無い旧い保存も、書かない。
 */
function mayWriteAgain(snapshot: PermissionSnapshot, op: PendingApproval): boolean {
  const sent = op.sentHead;
  return sent !== undefined && snapshot.head.seq === sent.seq && snapshot.head.hash === sent.hash;
}

/**
 * 仮の記録の追記の結果が分からなかった操作（provisional の段階、L-a）を続ける。最新のログで:
 * - この操作の仮の記録が未解決で残っている: その位置で、通常どおり StartSessionRequest へ進む。
 * - 無い: 送った時点から head が動いておらず（`mayWriteAgain`）、表示の時点の照合も保たれていれば、同じ記録
 *   （同じ operationId）を元と同じ位置に書く。すでに確定していれば、一意のタグで同じ位置が返る（二重にはならない）。
 *   どちらかが崩れていれば書かない（再判断を求める）。そのとき接続の位置が送った時点の head 以前なら、この操作は
 *   効いていない（停止）。後なら、確かめられない。
 * ログを読めない・届かないときは、保存を残したまま失敗を返す。
 */
export async function settleProvisional(
  settings: ClientSettings,
  op: PendingApproval,
): Promise<PendingApproval> {
  let found: number | undefined;
  // 表示の時点の照合が崩れていた（書かないと決めた）スナップショット。
  let refused: PermissionSnapshot | undefined;
  const guard = guardOf(op.client, op.shown);
  let seq: number | undefined;
  try {
    seq = await append(settings, provisionalOf(op), async (snapshot) => {
      found = snapshot.pending.get(op.operationId)?.originSeq;
      if (found !== undefined) return false;
      try {
        if (!mayWriteAgain(snapshot, op)) throw new ApiFailure("conflict");
        return guard === undefined || (await guard(snapshot));
      } catch (error) {
        refused = snapshot;
        throw error;
      }
    });
  } catch (error) {
    // 照合が崩れたとき以外（読めない・届かない・競合が続いた）は、保存を残したまま失敗を返す。
    if (refused === undefined) throw error;
    clearPending(settings, op.operationId);
    const connection = refused.connectionSeq?.(op.client) ?? 0;
    if (op.sentAfter !== undefined && connection <= op.sentAfter)
      throw new ApprovalStopped("conflict");
    throw new ApprovalUnconfirmed(op.operationId);
  }
  const at = found ?? seq;
  if (at === undefined) throw new ApiFailure("conflict");
  return { ...op, provisionalSeq: at, stage: "http" };
}

/**
 * この操作の仮の記録を、表示の時点の照合つきで書く。確定した位置を返す（照合が書かないと決めたら undefined）。
 * 送ったが結果が分からないときは、ログで照合する: あれば、その位置。無いと確かめたら `ApprovalNotRecorded`。
 * 照合できなければ、送った時点の head と世代とともに provisional の段階の操作を `recorded` に渡してから保存し、
 * その失敗を返す（保存が書けなくても、`recorded` の操作で続けられる）。
 */
export async function writeProvisional(
  settings: ClientSettings,
  op: PendingApproval,
  recorded?: (op: PendingApproval) => void,
): Promise<number | undefined> {
  const provisional = provisionalOf(op);
  try {
    return await append(settings, provisional, guardOf(op.client, op.shown));
  } catch (error) {
    if (!(error instanceof AppendUnknown)) throw error;
    const checked = await recheck(settings, error, provisional);
    if (checked?.recorded === true) return checked.seq;
    if (checked?.recorded === false) throw new ApprovalNotRecorded();
    const unsettled: PendingApproval = {
      ...op,
      sentAfter: error.sent.head.seq,
      sentHead: { seq: error.sent.head.seq, hash: error.sent.head.hash },
      stage: "provisional",
    };
    // 手元の操作を先にメモリへ渡す。保存（写し）が書けなくても、未確定とページの中の再試行を保つ（t198-2）。
    recorded?.(unsettled);
    savePending(settings, unsettled);
    throw error;
  }
}

/**
 * サーバがはっきり拒否した操作（cancel の段階。`refusal` はその拒否）の、仮の記録を取り消す（N3）。取り消しを書けた（または、もう解決して
 * いた）と確かめてから保存を消す。書けなければ保存を残し、`CancelPending`（後始末の操作を持つ）で返して、再開で
 * 書き直す。どちらでも、この操作は効かない（停止）。
 */
export async function cancelRejected(
  settings: ClientSettings,
  saved: PendingApproval,
  refusal?: ApiFailure,
): Promise<never> {
  // 拒否の理由とともに、取り消しの段階として先に保存する（取り消しを書けなくても、再開で書き直せる）。
  const op: PendingApproval =
    refusal === undefined
      ? saved
      : {
          ...saved,
          stage: "cancel",
          rejected: {
            code: refusal.code,
            ...(refusal.status === undefined ? {} : { status: refusal.status }),
          },
        };
  savePending(settings, op);
  const stopped = new ApprovalStopped(op.rejected?.code ?? "conflict", op.rejected?.status);
  try {
    await append(settings, { kind: "cancel_session", operationId: op.operationId }, (snapshot) =>
      Promise.resolve(snapshot.pending.has(op.operationId)),
    );
  } catch {
    throw new CancelPending(stopped.code, stopped.status, op);
  }
  clearPending(settings, op.operationId);
  throw stopped;
}

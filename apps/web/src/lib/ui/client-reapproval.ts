// oxlint-disable eslint/max-classes-per-file, eslint/max-lines -- この操作の結果の種類（未確認・取り消しの途中・停止など）と、その確かめ方を、同じ規則の隣に置く
import { ApiFailure } from "../api/index.ts";
import type { LogRecord, PermissionSnapshot } from "../sync/index.ts";
import {
  hasNewer,
  loadPending,
  pickCopy,
  readCopy,
  removeCopy,
  withApprovalLock,
  writeCopy,
  type ApprovalStage,
  type CancelReason,
  type LegacyApproval,
  type PendingApproval,
} from "./client-pending.ts";
import { snapshotOf, type ClientSettings } from "./client-settings.ts";
import { sameGrant, unchangedSince } from "./kind-grants.ts";

/*
 * 設定からの承認の、この操作の結果の確かめ方（設計 5.1.1 の R1。L73）。画面は「この操作の結果」と「この許可の今の
 * 効力」を分け、どちらも検証できた根拠からだけ言い切る。
 * 「止まった」（この操作で許可は付与されない）と言うのは、権限ログで次のどちらかを確かめたときだけ。
 * - (a) この写しが、X が未解決な head H に、cancel_session(X) を条件つきで追記し、その確定を確かめた。確かめ方は、
 *   自分の追記の appended（log が H + 1 を読み直して同じ内容と確かめた）か、結果が分からなかった追記を同じ H に
 *   送り直して受けた、H + 1 にある同じ内容の tag_taken（`client-approval.ts` の cancelStage）。初回の tag_taken は、
 *   別の写しの取り消しかもしれないので、読み直して (b) で判定する。
 * - (b) 由来の分かる P について、同じ検証済みのスナップショットで、head が P 以上、X が未解決でない、接続の位置が P より前。
 * サーバの拒否（conflict を含む）、取り消しの追記の失敗、記録や保存が無いこと、欠けた値・読み取りの失敗は根拠にしない。
 * P が分からない段階（provisional。仮記録の追記の結果が分からない）には R1 を使わず、送った時点の検証済みの head
 * （sentHead）の厳密な後続（sentHead.seq + 1、親が sentHead）の記録を読んで P を決める（`provisionalStatus`）。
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
 * `saved`（PR-3）: true は保存に cancel の写しがあると確かめた（保存からの再開＝「一覧を更新する」で取り消しが続く）。
 * false は無いと確かめた（このページのメモリの写しだけ）。undefined は保存を読めず分からない。
 */
export class CancelPending extends Error {
  constructor(
    readonly op: PendingApproval,
    readonly reason: CancelReason,
    readonly residue: boolean,
    readonly failure?: unknown,
    readonly saved?: boolean | undefined,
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
 * 仮記録（approve_session）の追記の結果が、まだ分からない（provisional の段階。P が分からない）。送る前に止めた
 * （not_written）とは言わない（L73）。`op` は provisional の段階のメモリの写し（保存が書けなくても、同じ照合を続けられる）。
 * `saved`: true は保存にこの操作の写しがあると確かめた（「一覧を更新する」で続く）。false は無いと確かめた。undefined は
 * 保存を読めず分からない。true のときだけ、保存から再開できると案内する。
 * `stuck`（PR-3）: 検証済みの head は sentHead より先にあるが、その厳密な後続を、この端末のログで読めない（親を持たない
 * entry、前のチェックポイントより前で消えた entry）。このときだけ、利用者が明示的に写しを片付けられる
 * （`discardUnverifiable`。権限ログには書かない）。
 */
export class ProvisionalUnknown extends Error {
  constructor(
    readonly op: PendingApproval,
    readonly saved: boolean | undefined,
    readonly failure?: unknown,
    readonly stuck = false,
  ) {
    super("provisional record outcome unknown");
  }

  get operationId(): string {
    return this.op.operationId;
  }
}

/**
 * 仮記録は書かれていない（sentHead の厳密な後続が別の記録で、X はそこに無い）。条件つきの追記は sentHead.seq + 1 に
 * しか着かないので、X はもう書かれない（F3）。この操作は承認し直しの記録を書いていない。
 */
export class ApprovalNotRecorded extends Error {
  constructor(readonly operationId: string) {
    super("approval provisional record was not written");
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
 * 写しが、このスナップショットの最新の復旧の ID に束縛されていない（docs/i6-log-repair.md の「権限と一回性」）。復旧の
 * 前の写し、旧い復旧の ID の写し、復旧の後の ID の無い写しのどれか。HTTP も追記も進めずに、写しを片付ける。
 * `stage`: 続きを止めた段階（その段階の送信・追記はしていない）。`removed`: 写しを消せたと確かめた（false は消せなかった）。
 * 照合した時点では、どちらも未定（`advance` が片付けてから添える）。
 */
export class ApprovalRepaired extends Error {
  constructor(
    readonly operationId: string,
    readonly stage?: ApprovalStage,
    readonly removed?: boolean,
  ) {
    super("approval copy is not bound to the latest repair");
  }
}

/**
 * 写しの復旧の ID が、検証済みのスナップショットの最新の復旧の ID と同じか（どちらも無いことを含む）。復旧を越えて
 * いない端末（ID の無いスナップショット）の ID の無い写しは、今のまま進む。
 */
export function boundToRepair(
  snapshot: Pick<PermissionSnapshot, "repair">,
  op: Pick<PendingApproval, "repair">,
): boolean {
  const latest = snapshot.repair;
  const bound = op.repair;
  if (latest === undefined || bound === undefined) return latest === bound;
  return latest.seq === bound.seq && latest.hash === bound.hash;
}

/** 仮記録の内容が、写しと同じか（client・効果・expectedGeneration）。 */
export function sameProvisional(record: LogRecord, op: PendingApproval | LegacyApproval): boolean {
  if (record.kind !== "approve_session") return false;
  if (record.client !== op.client || record.expectedGeneration !== op.expectedGeneration)
    return false;
  const { effect } = record;
  if (effect.kind !== op.kind) return false;
  const granted = "permissionsV2" in effect ? effect.permissionsV2 : effect.permissions;
  return granted !== undefined && sameGrant(granted, op.permissions);
}

/** P を決めた写し（http の段階。sentHead は持たない）。 */
export function withProvisional(
  op: PendingApproval,
  provisionalSeq: number,
  provisionalFrom: "append" | "log",
): PendingApproval {
  const { sentHead: _sent, ...rest } = op;
  return { ...rest, stage: "http", provisionalSeq, provisionalFrom };
}

/**
 * provisional の写し（P が分からない）を、同じ検証済みのスナップショットで確かめる（R1 の「P が分からない段階」）。
 * - pending: X は未解決（チェックポイントの持ち越しを含む）。P はその位置（由来 log）。内容が写しと違えば matches: false。
 * - resolved: X は sentHead の厳密な後続（sentHead.seq + 1、親が sentHead）にあり、もう解決した。P はその位置（由来 append）。
 * - unsent: head が sentHead のまま（位置と hash）。X は書かれていない。同じ条件つきの追記を送り直してよい（F3）。
 * - not_recorded: 厳密な後続は別の記録（チェックポイントを含む）。X は書かれておらず、もう書かれない。
 * - unverified: sentHead の厳密な後続を、まだ確かめられない（head が sentHead に届いていない、後続の entry を読めない、
 *   同じ位置で hash が違う）。X が未解決かどうかも分からないので、写しを消さず、書かずに未確認のまま残す
 *   （読めるようになったら、同じ写しで照合し直す）。
 * - unknown: 後続の X の内容が写しと違う。X は未解決でないので、この写しはもう付与しない（確かめられない）。
 */
export type ProvisionalStatus =
  | { kind: "pending"; op: PendingApproval; matches: boolean }
  | { kind: "resolved"; op: PendingApproval }
  | { kind: "unsent" }
  | { kind: "not_recorded" }
  | { kind: "unverified" }
  | { kind: "unknown" };

export function provisionalStatus(
  snapshot: PermissionSnapshot,
  op: PendingApproval,
): ProvisionalStatus {
  const pending = snapshot.pending.get(op.operationId);
  if (pending !== undefined)
    return {
      kind: "pending",
      op: withProvisional(op, pending.originSeq, "log"),
      matches: sameProvisional(pending.record, op),
    };
  const sent = op.sentHead;
  if (sent === undefined) return { kind: "unknown" };
  if (snapshot.head.seq < sent.seq) return { kind: "unverified" };
  if (snapshot.head.seq === sent.seq)
    return snapshot.head.hash === sent.hash ? { kind: "unsent" } : { kind: "unverified" };
  const next = snapshot.successorOf?.(sent);
  if (next === undefined) return { kind: "unverified" };
  if (
    next.kind === "record" &&
    next.record.kind === "approve_session" &&
    next.record.operationId === op.operationId
  )
    return sameProvisional(next.record, op)
      ? { kind: "resolved", op: withProvisional(op, next.seq, "append") }
      : { kind: "unknown" };
  return { kind: "not_recorded" };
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
 * - not_recorded: 仮の記録の追記の結果が分からなかったが、sentHead の厳密な後続が別の記録だった（書かれておらず、
 *   もう書かれない）。
 * - newer: 新しい版の写しがある（触らない）。
 * - repaired: 写しが、この端末が確かめた最新の復旧の ID に束縛されていない。続きを送らず・書かずに、写しを消した。
 * - repaired_kept: 同じく続きは止めたが、写しを消せたと確かめられなかった。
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
  | "not_recorded"
  | "newer"
  | "repaired"
  | "repaired_kept";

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
  if (failure instanceof ApprovalNotRecorded) return "not_recorded";
  if (failure instanceof ApprovalRepaired)
    return failure.removed === false ? "repaired_kept" : "repaired";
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
  // 最新の復旧に束縛されていない写しは、照合に使わず、書き戻さずに片付ける（再開も進めない）。
  if (!boundToRepair(snapshot, op))
    return removeCopy(settings, op.operationId) ? "repaired" : "repaired_kept";
  if (op.stage === "provisional") return provisionalOutcome(settings, op, snapshot, keep);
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

/** provisional の写しの結果（書かない照合だけ。送り直しは承認の流れの再開が行う）。 */
function provisionalOutcome(
  settings: ClientSettings,
  op: PendingApproval,
  snapshot: PermissionSnapshot,
  keep: (state: ReapprovalState) => ReapprovalState,
): ReapprovalState {
  const status = provisionalStatus(snapshot, op);
  switch (status.kind) {
    case "pending":
      return keep(
        status.matches && op.shown !== undefined && unchangedSince(snapshot, op.client, op.shown)
          ? "paused"
          : "unconfirmed",
      );
    case "unsent":
    case "unverified":
      return keep("unconfirmed");
    case "resolved": {
      removeCopy(settings, op.operationId);
      const outcome = resolvedOutcome(snapshot, status.op);
      if (outcome === "confirmed") return "reapproved";
      return outcome === "not_applied" ? "stopped" : "unknown";
    }
    case "not_recorded":
      removeCopy(settings, op.operationId);
      return "not_recorded";
    case "unknown":
      break;
  }
  removeCopy(settings, op.operationId);
  return "unknown";
}

// oxlint-disable eslint/max-lines, eslint/max-classes-per-file, import/max-dependencies -- 承認の共通の流れと再開入口を同じ規則の隣に置く
import type { ClientSession, SyncHead } from "@rime/api-types";
import { SyncRulesMismatch } from "../api/error.ts";
import { ApiFailure, opId } from "../api/index.ts";
import type { Permissions } from "../policy/index.ts";
import { Jobs } from "../signer/jobs.ts";
import { settleConnections } from "../signer/settle-connections.ts";
import type { LogDecision, PermissionSnapshot } from "../sync/index.ts";
import { recordLimit } from "../sync/append-record.ts";
import { PermissionsTooLarge } from "../sync/failure.ts";
import { connecting } from "../sync/state.ts";
import type { PermissionsV2 } from "../sync/types.ts";
import { encode } from "../sync/wire.ts";
import { MarkUnwritable, type ClientMark } from "./client-once.ts";
import {
  COPY_VERSION,
  hasNewer,
  legacyCopies,
  loadPending,
  pickCopy,
  readCopy,
  removeCopy,
  removeLegacy,
  withApprovalLock,
  writeCopy,
  type CancelReason,
  type PendingApproval,
} from "./client-pending.ts";
import {
  ApprovalBasisStale,
  ApprovalNewer,
  ApprovalNotRecorded,
  ApprovalRepaired,
  ApprovalStopped,
  ApprovalUnconfirmed,
  ApprovalUnverified,
  boundToRepair,
  CancelPending,
  provisionalStatus,
  ProvisionalUnknown,
  resolvedOutcome,
  sameProvisional,
  withProvisional,
} from "./client-reapproval.ts";
import {
  append,
  AppendUnknown,
  ClientDeferred,
  PermissionLogStopped,
  resumeClient,
  sameDecision,
  snapshotOf,
  type ClientSettings,
} from "./client-settings.ts";
import { basisFresh, mayStart, startDeadline } from "./client-start-deadline.ts";
import { isV2, unchangedSince, type ShownGrant } from "./kind-grants.ts";

/*
 * 設定からの承認（approve_session の仮記録 → StartSessionRequest → confirm_session または cancel_session）の共通の流れ
 * （設計 5.1.1 の R1〜R5。2 段の縮小の承認し直し・kind の ON・版 1 の広げる編集・block の解除が、どれもこれを使う）。
 * - R2: どの写しも、送る・書く前に、検証済みのログで X が未解決かを確かめる。ログを読めなければ送らない・書かない。
 * - R3: 開始の要求は、署名の ts について ts + 60 < startBy のときだけ送る（送るたび、時刻を補正して送り直すときも）。
 * - R4: conflict（理由を一つに決められない）は、送るのをやめて cancel の段階へ。ほかの拒否と結果の分からない失敗は、
 *   http の段階のまま、期限まで再開で送り直す。「止まった」はサーバの拒否からは言わない（R1 だけ）。
 * - R5: 写しは、アカウント・signer・クライアントごとの Web Lock の下で、保存を読み直してから進める。段階を戻さない。
 * - F3（PR-2）: 仮記録の追記の結果が分からなければ、provisional の段階の写し（送った時点の検証済みの head、sentHead）に
 *   する。仮記録を書き直すのは、最新の head が sentHead と同じときだけ（同じ条件つきの追記を送り直す）。それ以外は、
 *   sentHead の厳密な後続の記録を読んで P を決める（書かれていなければ、もう書かれない）。
 * - 復旧の束縛（docs/i6-log-repair.md の「権限と一回性」）: 写しは、作ったときにこの端末が確かめた最新の復旧の ID
 *   （越えた公開済みの復旧の H+1）を持つ。どの段階も、送る・書く直前のスナップショットの最新の復旧の ID と照合し
 *   （`requireRepair`）、違えば（復旧の前の写し・旧い ID・復旧の後の ID の無い写し）HTTP も追記も進めずに写しを
 *   片付ける（`ApprovalRepaired`）。復旧を越えていない端末では、どちらも無いので今のまま進む。
 */

/** 結果が分からない（サーバ側で適用済みかもしれない。2xx の本文を読めない invalid_response も）失敗の種類。 */
const UNKNOWN_OUTCOME = new Set(["network", "unavailable", "internal", "invalid_response"]);

/** 開始の要求の、署名の時刻が期限を過ぎた（送る直前に止めた）。 */
class StartExpired extends Error {
  constructor() {
    super("start deadline passed");
  }
}

/** 送る前の照合で、ログを読めなかった（送らない）。 */
class LogUnreadable extends Error {
  constructor() {
    super("permission log unreadable before a start");
  }
}

/** 確定を書かずに、cancel の段階へ進む（画面に出したときから権限・接続・狭める位置が変わっていた）。 */
class ConfirmChanged extends Error {
  constructor() {
    super("confirmation stopped");
  }
}

/** 照合で、X はもう解決していた。 */
class Resolved extends Error {
  constructor(readonly outcome: ReturnType<typeof resolvedOutcome>) {
    super("approval already resolved");
  }
}

type Started = { row: ClientSession } | { cancel: CancelReason };

function deviceKeyOf(settings: ClientSettings): string | undefined {
  return settings.api.signer?.publicKey;
}

/** 写しが今の端末の鍵で作られたか（不明は違うとみなす。R2 の結び付き）。 */
function sameDevice(settings: ClientSettings, op: PendingApproval): boolean {
  const device = deviceKeyOf(settings);
  return op.deviceKey !== undefined && device !== undefined && op.deviceKey === device;
}

/**
 * 送る・書く直前の検証済みのスナップショットで、写しが最新の復旧の ID に束縛されているかを確かめる。違えば
 * `ApprovalRepaired`（`advance` が写しを片付ける）。照合は、そのスナップショットで行う操作より前に置く。
 */
function requireRepair(snapshot: PermissionSnapshot, op: PendingApproval): void {
  if (!boundToRepair(snapshot, op)) throw new ApprovalRepaired(op.operationId);
}

/** 保存の写しを読む。読み取り自体が失敗したら "unreadable"（無いこととは分ける）。 */
function storedCopy(
  settings: ClientSettings,
  operationId: string,
): PendingApproval | undefined | "unreadable" {
  try {
    if (hasNewer(settings, operationId)) throw new ApprovalNewer(operationId);
    return readCopy(settings, operationId);
  } catch (error) {
    if (error instanceof ApprovalNewer) throw error;
    return "unreadable";
  }
}

/**
 * 保存に、この操作の写しがあると確かめたか（true）、無いと確かめたか（false）、保存を読めず分からないか（undefined）。
 * 再開できると案内するのは、true のときだけ。
 */
function savedState(settings: ClientSettings, operationId: string): boolean | undefined {
  const stored = storedCopy(settings, operationId);
  if (stored === "unreadable") return undefined;
  return stored !== undefined;
}

/**
 * 画面の文のため（PR-3）: 保存に、この写しの段階以上の写しがあると確かめたか（true。保存からの再開＝「一覧を更新する」で
 * 続く）、無い・古い段階しか無いと確かめたか（false。このページのメモリの写しだけ）、保存を読めず分からないか（undefined）。
 * 読むだけで、書かない。
 */
export function copySaved(settings: ClientSettings, op: PendingApproval): boolean | undefined {
  let stored: ReturnType<typeof storedCopy>;
  try {
    stored = storedCopy(settings, op.operationId);
  } catch {
    // 新しい版の写しがある（この読み手は触らない）。保存から続くとは言わない。
    return undefined;
  }
  if (stored === "unreadable") return undefined;
  if (stored === undefined) return false;
  return pickCopy(op, stored).stage === stored.stage;
}

/**
 * X が未解決なスナップショットで、P の由来が無い写し（旧い写し）の P を、ログの未解決の仮記録から検証する（R1 の P の由来）。
 * client・内容・位置のどれかが違えば undefined（証明できない）。
 */
function verifiedFromLog(
  snapshot: PermissionSnapshot,
  op: PendingApproval,
): PendingApproval | undefined {
  const pending = snapshot.pending.get(op.operationId);
  if (
    pending === undefined ||
    pending.originSeq !== op.provisionalSeq ||
    !sameProvisional(pending.record, op)
  )
    return undefined;
  if (op.provisionalFrom !== undefined) return op;
  return { ...op, provisionalSeq: pending.originSeq, provisionalFrom: "log" };
}

/** P の由来の無い写しに、ログの未解決の仮記録（同じ client）の位置を、由来 log として持たせる。 */
function withLoggedOrigin(
  op: PendingApproval,
  provisional: { originSeq: number; record: LogDecision },
): PendingApproval {
  const { record } = provisional;
  if (
    op.provisionalFrom !== undefined ||
    record.kind !== "approve_session" ||
    record.client !== op.client
  )
    return op;
  return { ...op, provisionalSeq: provisional.originSeq, provisionalFrom: "log" };
}

/** 解決していた X の結果を、写しを片付けてから、結果の種類で返す・投げる（R1(b) と確定の判定）。 */
function settleResolved(
  settings: ClientSettings,
  op: PendingApproval,
  snapshot: PermissionSnapshot,
) {
  const outcome = resolvedOutcome(snapshot, op);
  removeCopy(settings, op.operationId);
  if (outcome === "confirmed") return;
  if (outcome === "not_applied") throw new ApprovalStopped(op.operationId);
  throw new ApprovalUnconfirmed(op.operationId);
}

/** cancel の段階へ進む。保存した写しを cancel で上書きし、書けなければ消す。どちらもできなければ residue。 */
function toCancel(
  settings: ClientSettings,
  op: PendingApproval,
  reason: CancelReason,
): { op: PendingApproval; residue: boolean } {
  const next: PendingApproval = { ...op, stage: "cancel", cancelReason: reason };
  const written = writeCopy(settings, next);
  if (written !== "failed") return { op: next, residue: false };
  return { op: next, residue: !removeCopy(settings, op.operationId) };
}

/**
 * cancel の写しを保存に残そうとして、cancel でない古い写しが残り得るか（保存を読めない、書き換えも削除もできない）。
 * 保存に写しが無ければ、書けなくても古い写しは残らない。
 */
function staleRemains(settings: ClientSettings, op: PendingApproval): boolean {
  const stored = storedCopy(settings, op.operationId);
  if (stored === "unreadable") return true;
  if (stored === undefined) {
    writeCopy(settings, op);
    return false;
  }
  if (stored.stage === "cancel" || writeCopy(settings, op) !== "failed") return false;
  return !removeCopy(settings, op.operationId);
}

/**
 * http の段階（R2・R3・R4）。端末の鍵が違う・期限切れなら送らずに cancel へ。ログで X が未解決のときだけ送る。
 */
// oxlint-disable-next-line eslint/max-lines-per-function -- Keep the R5 guards and retry classification together.
async function sendStart(settings: ClientSettings, op: PendingApproval): Promise<Started> {
  if (!sameDevice(settings, op) || !mayStart(op.startBy, settings.api.now())) {
    requireRepair(await snapshotOf(settings.log, true), op);
    return { cancel: sameDevice(settings, op) ? "expired" : "device" };
  }
  // 送るたび（結果の分からない再送、時刻を補正した送り直しも）、その ts の期限と、最新のログで X が未解決かを確かめる。
  // 解決していれば送らずに、同じスナップショットで判定する（R2。判定は R1 の証拠の条件）。
  const api = settings.api.recordSignedSend(async (ts) => {
    if (!mayStart(op.startBy, ts)) throw new StartExpired();
    const snapshot = await snapshotOf(settings.log, true).catch((error: unknown) => {
      if (error instanceof PermissionLogStopped || error instanceof SyncRulesMismatch) throw error;
      throw new LogUnreadable();
    });
    requireRepair(snapshot, op);
    const provisional = snapshot.pending.get(op.operationId);
    if (provisional === undefined) throw new Resolved(resolvedOutcome(snapshot, op));
    if (provisional.originSeq !== op.provisionalSeq || !sameProvisional(provisional.record, op))
      throw new ApprovalUnverified(op.operationId);
    if (
      (snapshot.lastNarrowing?.(op.client) ?? 0) > provisional.originSeq ||
      (op.shown !== undefined && !unchangedSince(snapshot, op.client, op.shown))
    )
      throw new ConfirmChanged();
    await settings.section?.beforeSession(op.client);
  });
  let last: unknown;
  /* oxlint-disable eslint/no-await-in-loop */
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const row = await api.request<ClientSession>("POST", "/v1/sessions", {
        op_id: op.operationId,
        account_id: settings.accountId,
        client_key: op.client,
        expected_generation: op.expectedGeneration,
      });
      return { row };
    } catch (error) {
      if (error instanceof Resolved) throw error;
      if (error instanceof ApprovalRepaired) throw error;
      if (error instanceof PermissionLogStopped || error instanceof SyncRulesMismatch) throw error;
      if (error instanceof LogUnreadable) throw new ApiFailure("unavailable");
      if (error instanceof ConfirmChanged) return { cancel: "changed" };
      if (error instanceof StartExpired) return { cancel: "expired" };
      if (error instanceof ApiFailure && error.code === "conflict") return { cancel: "conflict" };
      const failure =
        error instanceof DOMException && error.name === "TimeoutError"
          ? new ApiFailure("network")
          : error;
      if (!(failure instanceof ApiFailure) || !UNKNOWN_OUTCOME.has(failure.code)) throw failure;
      last = failure;
    }
  }
  /* oxlint-enable eslint/no-await-in-loop */
  throw last;
}

/**
 * confirm の段階（R2）。最新のログで X が未解決のときだけ、条件つきで confirm_session を書く。shown の無い block の解除も
 * 照合する。P の由来の無い写し（旧い写し）は、同じログで client・内容・位置を確かめてから（ログ専用の移行）。
 * - 画面に出した権限・接続の位置・狭める位置（R2a）が崩れていれば、書かずに cancel の段階へ進む。
 * - 書いたあとは、同じ条件で確定を確かめる（R1 の確定の判定）。
 */
async function confirmStage(settings: ClientSettings, start: PendingApproval): Promise<void> {
  let op = start;
  await append(settings, { kind: "confirm_session", operationId: op.operationId }, (snapshot) => {
    if (!boundToRepair(snapshot, op)) return Promise.reject(new ApprovalRepaired(op.operationId));
    const provisional = snapshot.pending.get(op.operationId);
    if (provisional === undefined)
      return Promise.reject(new Resolved(resolvedOutcome(snapshot, op)));
    const verified = verifiedFromLog(snapshot, op);
    if (verified === undefined) return Promise.reject(new ApprovalUnverified(op.operationId));
    op = verified;
    const narrowed = (snapshot.lastNarrowing?.(op.client) ?? 0) > provisional.originSeq;
    const changed = op.shown !== undefined && !unchangedSince(snapshot, op.client, op.shown);
    return narrowed || changed ? Promise.reject(new ConfirmChanged()) : Promise.resolve(true);
  });
  if (op !== start) writeCopy(settings, op);
  settleResolved(settings, op, await snapshotOf(settings.log));
}

/**
 * cancel の段階（R1(a)・R2）。X が未解決なら、その head H に条件つきで cancel_session を書き、確定（H + 1）を確かめたら
 * 「止まった」。解決していれば書かず、R1(b) と確定の判定で決める（別のタブが確定していたら、止まったと言わない）。
 * どれも確かめられなければ `CancelPending`（写しは cancel のまま。保存が無ければ書き戻す）。
 */
// oxlint-disable-next-line eslint/max-lines-per-function -- Preserve the same R1 evidence and the unfinished cancellation.
async function cancelStage(
  settings: ClientSettings,
  start: PendingApproval,
  residue: boolean,
): Promise<void> {
  let op = start;
  const reason = op.cancelReason ?? "conflict";
  // 保存の読み書きが失敗しても、cancel のメモリの写しは必ず返す。読めなければ、古い写しが残り得る（residue）。
  // 画面の文のため、cancel の写しが保存にあるかを、読み直して添える（PR-3。書き込みは staleRemains のまま）。
  const pendingCancel = (cause?: unknown) => {
    const stale = residue || staleRemains(settings, op);
    return new CancelPending(op, reason, stale, cause, copySaved(settings, op));
  };
  const decision = { kind: "cancel_session", operationId: op.operationId } as const;
  /* oxlint-disable eslint/no-await-in-loop */
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let snapshot: PermissionSnapshot;
    try {
      snapshot = await snapshotOf(settings.log, true);
    } catch (error) {
      throw pendingCancel(error);
    }
    requireRepair(snapshot, op);
    const provisional = snapshot.pending.get(op.operationId);
    if (provisional === undefined) {
      settleResolved(settings, op, snapshot);
      return;
    }
    // 旧い写しなどで P の由来が無ければ、X の未解決の仮記録の位置を使う（取り消しは X の識別子だけで当たる）。
    op = withLoggedOrigin(op, provisional);
    const retainCopy = (cause: unknown): never => {
      if (cause instanceof MarkUnwritable || cause instanceof ClientDeferred)
        throw pendingCancel(cause);
      throw cause;
    };
    const reply = await settings.log.appendDecision(snapshot, decision).catch(retainCopy);
    // R1(a) は、この写しの条件つきの追記の確定（log が H + 1 を読み直して同じ内容と確かめた appended）か、結果の
    // 分からなかった追記を同じ H に送り直して受けた、H + 1 の同じ内容の tag_taken。初回の tag_taken は、別の写しの
    // 取り消しかもしれないので、読み直して (b) で判定する。
    const settled =
      reply.result === "unavailable"
        ? await resendCancel(settings, snapshot, decision).catch(retainCopy)
        : reply.result === "appended";
    if (settled === true) {
      removeCopy(settings, op.operationId);
      throw new ApprovalStopped(op.operationId);
    }
    if (settled === "unknown") throw pendingCancel(reply);
    if (settled !== "reread" && reply.result !== "behind" && reply.result !== "tag_taken")
      throw pendingCancel(reply);
  }
  /* oxlint-enable eslint/no-await-in-loop */
  throw pendingCancel();
}

/**
 * 結果の分からなかった取り消しを、同じスナップショット（同じ H）に送り直す（R1(a) の二つ目の確かめ方）。
 * true: appended、または H + 1 にある同じ内容の tag_taken（この写しの追記の確定）。"reread": 別の結果なので読み直す。
 * "unknown": 送り直しも結果が分からない。
 */
async function resendCancel(
  settings: ClientSettings,
  at: PermissionSnapshot,
  decision: Extract<LogDecision, { kind: "cancel_session" }>,
): Promise<true | "reread" | "unknown"> {
  /* oxlint-disable eslint/no-await-in-loop */
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const reply = await settings.log.appendDecision(at, decision);
    if (reply.result === "appended") return true;
    if (
      reply.result === "tag_taken" &&
      reply.seq === at.head.seq + 1 &&
      sameDecision(reply.collision, decision)
    )
      return true;
    if (reply.result !== "unavailable") return "reread";
  }
  /* oxlint-enable eslint/no-await-in-loop */
  return "unknown";
}

/**
 * provisional の段階（F3、R1 の「P が分からない段階」）。最新のログで、X の仮記録が未解決なら P（由来 log）を持つ
 * http の写しを返す。head が sentHead のままなら、同じ条件つきの追記を同じ head に送り直す。どちらでもなければ、
 * sentHead の厳密な後続を読む: X なら解決済みの結果（R1(b) と確定の判定）、別の記録なら `ApprovalNotRecorded`、
 * X の内容が写しと違えば `ApprovalUnconfirmed`。ログを読めない・後続をまだ確かめられない（古い head・後続の欠落・
 * 同じ位置の別の hash）・送り直しの結果も分からないときは `ProvisionalUnknown`（写しは残し、書かない）。
 */
async function settleProvisional(
  settings: ClientSettings,
  start: PendingApproval,
): Promise<PendingApproval> {
  const record = provisionalRecord(start);
  const pending = (failure?: unknown, stuck = false): ProvisionalUnknown =>
    new ProvisionalUnknown(start, savedState(settings, start.operationId), failure, stuck);
  /* oxlint-disable eslint/no-await-in-loop */
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let snapshot: PermissionSnapshot;
    try {
      snapshot = await snapshotOf(settings.log, true);
    } catch (error) {
      throw pending(error);
    }
    requireRepair(snapshot, start);
    const status = provisionalStatus(snapshot, start);
    switch (status.kind) {
      case "pending": {
        // 内容が写しと違う仮記録は確定へ進めず、取り消す（確定は、ログの仮記録の内容を適用するため）。
        const next = status.matches
          ? status.op
          : { ...status.op, stage: "cancel" as const, cancelReason: "changed" as const };
        writeCopy(settings, next);
        return next;
      }
      case "resolved":
        throw new Resolved(resolvedOutcome(snapshot, status.op));
      case "not_recorded":
        removeCopy(settings, start.operationId);
        throw new ApprovalNotRecorded(start.operationId);
      case "unknown":
        removeCopy(settings, start.operationId);
        throw new ApprovalUnconfirmed(start.operationId);
      case "unverified":
        // sentHead の厳密な後続を確かめられない: 書かず、写しを残して未確認のまま（読めるようになったら照合し直す）。
        // head が sentHead より先なのに後続を読めないときは、利用者が片付けられることを添える（PR-3）。
        throw pending(undefined, pastSentHead(snapshot, start));
      case "unsent": {
        const next = await resendProvisional(settings, snapshot, start, record);
        if (next !== "reread") return next;
      }
    }
  }
  /* oxlint-enable eslint/no-await-in-loop */
  throw pending();
}

/**
 * 検証済みの head が sentHead より先にあり、X が未解決でなく、sentHead の厳密な後続を読めない（PR-3）。このとき、この
 * provisional の写しは、もう何も付与しない: 仮記録を送り直すのは head が sentHead と同じときだけ（F3）、確定は X が
 * 未解決のときだけ（F1）。後続は、親を持たない entry や前のチェックポイントより前で消えた entry で、読めないまま残り得る。
 */
function pastSentHead(snapshot: PermissionSnapshot, op: PendingApproval): boolean {
  const sent = op.sentHead;
  return (
    sent !== undefined &&
    !snapshot.pending.has(op.operationId) &&
    snapshot.head.seq > sent.seq &&
    snapshot.successorOf?.(sent) === undefined
  );
}

/**
 * head は sentHead のまま: 同じ条件つきの追記を、同じ head にもう一度送る（F3）。確定したら P（由来 append）を持つ写し、
 * head が動いていたら "reread"。今の端末の鍵で作っていない写しは送り直さない（R2 の結び付き。確かめられないとして
 * 写しを片付ける）。送り直しの結果も分からなければ `ProvisionalUnknown`。
 */
async function resendProvisional(
  settings: ClientSettings,
  snapshot: PermissionSnapshot,
  start: PendingApproval,
  record: LogDecision,
): Promise<PendingApproval | "reread"> {
  if (!sameDevice(settings, start)) {
    removeCopy(settings, start.operationId);
    throw new ApprovalUnconfirmed(start.operationId);
  }
  const reply = await settings.log.appendDecision(snapshot, record);
  const next = provisionalAt(reply, start, record);
  if (next !== undefined) {
    writeCopy(settings, next);
    return next;
  }
  if (reply.result === "behind" || reply.result === "tag_taken") return "reread";
  throw new ProvisionalUnknown(start, savedState(settings, start.operationId), reply);
}

/**
 * 送り直した仮記録が確定した（appended、または写しと同じ内容の tag_taken）なら、その位置を P（由来 append）にした写し。
 */
function provisionalAt(
  reply: Awaited<ReturnType<ClientSettings["log"]["appendDecision"]>>,
  start: PendingApproval,
  record: LogDecision,
): PendingApproval | undefined {
  if (reply.result === "appended") return withProvisional(start, reply.seq, "append");
  if (
    reply.result === "tag_taken" &&
    sameDecision(reply.collision, record) &&
    reply.collision.kind === "record" &&
    sameProvisional(reply.collision.record, start)
  )
    return withProvisional(start, reply.seq, "append");
  return undefined;
}

/** 写しの仮記録（approve_session）。 */
function provisionalRecord(
  op: Pick<
    PendingApproval,
    "client" | "operationId" | "expectedGeneration" | "kind" | "permissions"
  >,
): Extract<LogDecision, { kind: "approve_session" }> {
  const { client, kind, permissions } = op;
  return {
    kind: "approve_session",
    client,
    operationId: op.operationId,
    expectedGeneration: op.expectedGeneration,
    effect: isV2(permissions) ? { kind, permissionsV2: permissions } : { kind, permissions },
  };
}

/**
 * 進める写し。保存を読めないと、ほかのタブが進めた段階（cancel など）が分からないので、cancel のメモリの写しだけ、
 * ログの取り消しを続ける（ほかの段階は進めない）。
 */
function currentOf(
  memory: PendingApproval,
  stored: PendingApproval | undefined | "unreadable",
): PendingApproval {
  if (stored !== "unreadable") return pickCopy(memory, stored);
  if (memory.stage !== "cancel") throw new ApiFailure("storage_failed");
  return memory;
}

/**
 * 写しを一段ずつ進める（呼び出し元が Web Lock を持つ）。保存を読み直し、段階の進んだほうを使う。
 * 成功（確定を確かめた）なら、受理した行を返す（ほかのタブが確定していたら undefined）。
 */
// oxlint-disable-next-line eslint/max-lines-per-function -- The lock owns every observed stage change.
async function advance(
  settings: ClientSettings,
  memory: PendingApproval,
): Promise<ClientSession | undefined> {
  const stored = storedCopy(settings, memory.operationId);
  let op = currentOf(memory, stored);
  if (
    op.accountId !== settings.accountId ||
    (op.signerKey ?? settings.signerKey) !== settings.signerKey ||
    (settings.section !== undefined && op.client !== settings.section.client)
  )
    throw new ApiFailure("forbidden");
  let row: ClientSession | undefined;
  let residue = stored === "unreadable";
  try {
    if (op.stage === "provisional") op = await settleProvisional(settings, op);
    // 今の端末の鍵で作っていない写し（旧い写しの引き継ぎを除く）は、確定に進めず、ログの照合と取り消しだけを行う（R2）。
    if (op.stage === "confirm" && op.migrated !== "legacy" && !sameDevice(settings, op)) {
      requireRepair(await snapshotOf(settings.log, true), op);
      ({ op, residue } = toCancel(settings, op, "device"));
    }
    if (op.stage === "http" && writeCopy(settings, op) === "kept") {
      const again = storedCopy(settings, op.operationId);
      if (again !== "unreadable") op = pickCopy(op, again);
    }
    if (op.stage === "http") {
      const started = await sendStart(settings, op);
      if ("cancel" in started) ({ op, residue } = toCancel(settings, op, started.cancel));
      else {
        row = started.row;
        op = { ...op, stage: "confirm" };
        writeCopy(settings, op);
      }
    }
    if (op.stage === "confirm") {
      try {
        await confirmStage(settings, op);
        return row;
      } catch (error) {
        if (!(error instanceof ConfirmChanged)) throw error;
        ({ op, residue } = toCancel(settings, op, "changed"));
      }
    }
    await cancelStage(settings, op, residue);
    return row;
  } catch (error) {
    // 最新の復旧に束縛されていない写しは、送らず・書かずに片付ける（どの段階でも）。
    if (error instanceof ApprovalRepaired)
      throw new ApprovalRepaired(op.operationId, op.stage, removeCopy(settings, op.operationId));
    if (!(error instanceof Resolved)) throw error;
    removeCopy(settings, op.operationId);
    if (error.outcome === "confirmed") return row;
    if (error.outcome === "not_applied") throw new ApprovalStopped(op.operationId);
    throw new ApprovalUnconfirmed(op.operationId);
  }
}

/**
 * 仮記録が一つの記録の上限に収まるか。何かを書く前に確かめる（相手を決めた許可が多いアプリで、上限を超え得る）。
 * 大きさは、送る記録と同じ形（操作 ID は 64 桁）で数える。
 */
export function requireRecordable(
  op: Pick<PendingApproval, "client" | "expectedGeneration" | "kind" | "permissions">,
): void {
  const record = provisionalRecord({ ...op, operationId: "0".repeat(64) });
  const bytes = encode({ ...record, v: isV2(op.permissions) ? 2 : 1 });
  if (bytes.length > recordLimit(true)) throw new PermissionsTooLarge();
}

/** 確定も取り消しもされていない、このアプリの新しい接続の job ID。`after` は、これより後の承認だけにする位置。 */
function unsettledConnects(snapshot: PermissionSnapshot, client: string, after: number): string[] {
  return [...snapshot.pending.values()].flatMap(({ originSeq, record }) =>
    record.kind === "decision" &&
    record.client === client &&
    record.effect?.kind === "connect" &&
    originSeq > after
      ? [record.jobId]
      : [],
  );
}

/**
 * 前の接続の許可を土台にした変更の前に、確定も取り消しもされていない新しい接続の結果を、サーバに確かめる。
 * 依頼がログから消えた後や 48 時間の後でも、結果が残っていれば、ここで片付く（t530）。
 * - 片付いたか、まだつなぐ途中（`connecting`）なら、変更は書かずに止める。片付いていれば、次の操作は通る。
 * - サーバが答えたのに片付かなければ（応答か追記を一度失った、答えがログの証拠と合わない）、これも止める。サーバは
 *   結果を 48 時間で忘れるので、ずっとは止まらない。
 * - サーバが結果を知らなければ、止めない。サーバに聞けなければ、その失敗を投げる（変更は書かない）。
 * - 依頼がログに無い版 1 の接続は、聞く job が分からないので、止めない。
 * `narrowedAt` は 2 段の縮小の 1 段目の位置。それより前の接続は 1 段目で確かめてあり、後で確定しても許可は広がらない。
 */
export async function refuseWhileConnecting(
  settings: ClientSettings,
  snapshot: PermissionSnapshot,
  client: string,
  narrowedAt = 0,
): Promise<void> {
  const unsettled = unsettledConnects(snapshot, client, narrowedAt);
  if (unsettled.length === 0) return;
  const settling =
    settings.section?.settleConnections() ??
    settleConnections(settings.log, new Jobs(settings.api), client);
  const answered = await settling;
  const latest = await snapshotOf(settings.log, true);
  if (
    connecting(latest, client, settings.api.now()) ||
    unsettled.some((jobId) => answered.includes(jobId) || !latest.pending.has(jobId))
  )
    throw new ApiFailure("conflict");
}

/** 開始の要求の基準（R3）。`generation` は利用者に見せた行の世代、`basis` はその一覧の応答から決めた B。 */
export interface ShownRow {
  generation: number;
  basis: number;
}

/**
 * block の解除と、承認のし直し。広げる変更なので仮の記録 → StartSessionRequest → 確定の順。
 * `at` は利用者に見せた行（世代と期限の基準 B）。期限 startBy = min(今 + 24 時間, B + 安全上限) を写しに入れる。
 * 安全上限までの残りが短ければ、仮記録を書かずに `ApprovalBasisStale`（一覧を取り直して決め直してもらう）。
 * `shown`（画面に出した権限と接続の位置）を渡すと、仮の記録と確定のそれぞれの追記の直前に最新ログと照合し、
 * 変わっていれば仮の記録を書かない（conflict）、または確定を書かずに取り消しへ進む。
 * `recorded` には仮の記録を書いた操作を渡す（結果があいまいなとき、保存の有無に依らず照合できる、M2a）。
 */
export function approveClient(
  settings: ClientSettings,
  client: string,
  kind: "unblock" | "reauthorize",
  permissions: Permissions | PermissionsV2,
  at: ShownRow,
  shown?: ShownGrant,
  recorded?: (op: PendingApproval) => void,
): Promise<ClientSession | undefined> {
  const createdAt = settings.api.now();
  if (!basisFresh(createdAt, at.basis)) return Promise.reject(new ApprovalBasisStale());
  const deviceKey = deviceKeyOf(settings);
  if (deviceKey === undefined) return Promise.reject(new ApiFailure("signing_failed"));
  const base = {
    v: COPY_VERSION,
    operationId: opId(),
    accountId: settings.accountId,
    signerKey: settings.signerKey,
    deviceKey,
    client,
    expectedGeneration: at.generation,
    kind,
    permissions,
    ...(shown === undefined ? {} : { shown }),
    startBy: startDeadline(createdAt, at.basis),
    stage: "http",
  } satisfies Omit<PendingApproval, "provisionalSeq" | "provisionalFrom">;
  return withApprovalLock(settings, client, () => startApproval(settings, base, recorded));
}

/**
 * 仮記録を（画面に出したときのままなら）書き、その位置を P（由来 append）として写しに入れて進める。
 * 送ったが確定したか分からなければ（P が分からない）、送った時点の head（sentHead）を持つ provisional の写しにして、
 * 同じ照合で進める（送る前の中止＝照合の拒否・読めない、とは分ける。L73）。
 */
async function startApproval(
  settings: ClientSettings,
  base: Omit<PendingApproval, "provisionalSeq" | "provisionalFrom">,
  recorded?: (op: PendingApproval) => void,
): Promise<ClientSession | undefined> {
  requireRecordable(base);
  const { client, shown } = base;
  let provisionalSeq: number | undefined;
  // 仮記録を送ったスナップショットの最新の復旧の ID（写しの束縛）。送るたびに、その head のものに置き換える。
  let bound: Pick<PendingApproval, "repair"> = {};
  try {
    provisionalSeq = await append(settings, provisionalRecord(base), async (snapshot) => {
      bound = snapshot.repair === undefined ? {} : { repair: { ...snapshot.repair } };
      // block の解除は前の許可を土台にしない。block の前に承認した接続は、後で確定しても許可を変えない。
      if (base.kind === "reauthorize")
        await refuseWhileConnecting(settings, snapshot, client, shown?.narrowedAt);
      if (shown === undefined) return true;
      if (!unchangedSince(snapshot, client, shown)) throw new ApiFailure("conflict");
      return true;
    });
  } catch (error) {
    if (!(error instanceof AppendUnknown)) throw error;
    const op: PendingApproval = {
      ...base,
      ...bound,
      stage: "provisional",
      sentHead: error.sentHead,
    };
    writeCopy(settings, op);
    recorded?.(op);
    return advance(settings, op);
  }
  if (provisionalSeq === undefined) throw new ApiFailure("conflict");
  const op: PendingApproval = { ...base, ...bound, provisionalSeq, provisionalFrom: "append" };
  writeCopy(settings, op);
  recorded?.(op);
  return advance(settings, op);
}

/**
 * 旧い接頭辞（main の版）の写しを、新しい名前空間へ引き継ぐ（R5）。HTTP は送らない。
 * - http: 期限が無いので期限切れとして、cancel の段階で移す。
 * - confirm: ログ専用の移行。同じログで X の仮記録の client・内容・位置が一致したときだけ confirm（P の由来 log）。
 *   証明できなければ、P の由来の無い confirm の写し（確定へ進めない未確認の写し）として移す。
 * 移したあとで旧いキーを消す。書けなければ旧いキーは残し、メモリの写しで続ける。
 */
async function migrateLegacy(settings: ClientSettings): Promise<PendingApproval[]> {
  const moved: PendingApproval[] = [];
  /* oxlint-disable eslint/no-await-in-loop */
  for (const { key, copy } of legacyCopies(settings)) {
    const base: PendingApproval = {
      v: COPY_VERSION,
      operationId: copy.operationId,
      accountId: settings.accountId,
      client: copy.client,
      expectedGeneration: copy.expectedGeneration,
      kind: copy.kind,
      permissions: copy.permissions,
      ...(copy.shown === undefined ? {} : { shown: copy.shown }),
      ...(copy.provisionalSeq === undefined ? {} : { provisionalSeq: copy.provisionalSeq }),
      stage: copy.stage === "http" ? "cancel" : "confirm",
      migrated: "legacy",
      ...(copy.stage === "http" ? { cancelReason: "expired" as const } : {}),
    };
    const next = await resumeClient(settings, copy.client, (current) =>
      withApprovalLock(current, copy.client, async () => {
        if (readCopy(current, copy.operationId) !== undefined) return null;
        if (
          !legacyCopies(current).some(
            (entry) =>
              entry.key === key &&
              entry.copy.operationId === copy.operationId &&
              entry.copy.client === copy.client,
          )
        )
          return null;
        let migrated = base;
        const snapshot = await snapshotOf(current.log, true);
        if (base.stage === "confirm") migrated = verifiedFromLog(snapshot, base) ?? base;
        if (writeCopy(current, migrated) === "saved") removeLegacy(current, key);
        return migrated;
      }),
    ).catch(() => null);
    if (next !== null) moved.push(next);
  }
  /* oxlint-enable eslint/no-await-in-loop */
  return moved;
}

/**
 * 中断した承認があれば、同じ操作を引き継いで進める。確定を確かめた件数を返す。
 * 一件が失敗しても残りを続け、最初のエラーを最後に投げる（保存した操作は残る）。
 * `settled` には、一件ごとの結果（確定した＝error なし）を伝える（画面の N2 の状態）。
 */
export async function resumeApprovals(
  settings: ClientSettings,
  settled?: (op: PendingApproval, error?: unknown) => void,
): Promise<number> {
  let first: Error | undefined;
  let done = 0;
  const moved = await migrateLegacy(settings);
  const queue = new Map(loadPending(settings).map((op) => [op.operationId, op] as const));
  for (const op of moved) if (!queue.has(op.operationId)) queue.set(op.operationId, op);
  /* oxlint-disable eslint/no-await-in-loop */
  for (const pending of queue.values()) {
    try {
      const resumed = await resumeClient(settings, pending.client, (current) =>
        withApprovalLock(current, pending.client, async () => {
          if (
            current.section !== undefined &&
            !moved.includes(pending) &&
            storedCopy(current, pending.operationId) === undefined
          )
            return false;
          await advance(current, pending);
          return true;
        }),
      );
      if (!resumed) continue;
      done += 1;
      settled?.(pending);
    } catch (error) {
      if (error instanceof ClientDeferred) {
        settled?.(pending, error);
        continue;
      }
      first ??= error instanceof Error ? error : new ApiFailure("unavailable");
      settled?.(pending, error);
    }
  }
  /* oxlint-enable eslint/no-await-in-loop */
  if (first !== undefined) throw first;
  return done;
}

/**
 * 利用者が明示的に、後続を確かめられないまま残った provisional の写しを片付ける（PR-3）。権限ログには何も書かず、許可は
 * 変えない。Web Lock の下で保存とログを読み直し、`pastSentHead` が成り立つときだけ、この操作の写し（版 1・2）を消す。
 * 消したら true。成り立たない（後続を読めるようになった、X が未解決、head が sentHead に届いていない・同じ、段階が進んだ、
 * 保存・ログを読めない）、または消せなかったら false（写しは残り、同じ照合を続ける）。
 */
export function discardUnverifiable(
  settings: ClientSettings,
  memory: PendingApproval,
): Promise<boolean> {
  return resumeClient(settings, memory.client, (current) =>
    withApprovalLock(current, memory.client, async () => {
      const stored = storedCopy(current, memory.operationId);
      if (stored === "unreadable") return false;
      const op = pickCopy(memory, stored);
      if (op.stage !== "provisional") return false;
      const snapshot = await snapshotOf(current.log).catch(() => null);
      if (snapshot === null || !pastSentHead(snapshot, op)) return false;
      return removeCopy(current, op.operationId);
    }),
  ).catch((cause: unknown) => {
    if (cause instanceof ClientDeferred) throw cause;
    return false;
  });
}

/** 手元の一件（保存が書けなかったメモリの写しなど）を、Web Lock の下で進める（取り消しを続ける）。 */
export function continueApproval(
  settings: ClientSettings,
  op: PendingApproval,
): Promise<ClientSession | undefined> {
  return resumeClient(settings, op.client, (current) =>
    withApprovalLock(current, op.client, () => advance(current, op)),
  );
}

/** 証明した未解決の仮記録を、写しの復元や接続開始をせずに取り消す。 */
export function cancelMarkedApproval(
  settings: ClientSettings,
  client: string,
  head: SyncHead,
  origin: NonNullable<ClientMark["provisional"]>,
): Promise<void> {
  return resumeClient(settings, client, (current) =>
    withApprovalLock(current, client, async () => {
      const snapshot = await snapshotOf(current.log, true);
      const { record, originSeq } = origin;
      const pending = snapshot.pending.get(record.operationId);
      const copy: PendingApproval = {
        v: COPY_VERSION,
        operationId: record.operationId,
        accountId: current.accountId,
        client,
        expectedGeneration: record.expectedGeneration,
        permissions:
          "permissionsV2" in record.effect
            ? record.effect.permissionsV2
            : record.effect.permissions,
        kind: record.effect.kind,
        provisionalSeq: originSeq,
        provisionalFrom: "log",
        stage: "cancel",
        // ログで証明した仮記録から作る写し（保存から読まない）。今のスナップショットの復旧の ID に束縛する。
        ...(snapshot.repair === undefined ? {} : { repair: { ...snapshot.repair } }),
      };
      if (
        record.client !== client ||
        pending?.originSeq !== originSeq ||
        !sameProvisional(pending.record, copy) ||
        snapshot.head.seq !== head.seq ||
        snapshot.head.hash !== head.hash
      )
        throw new ClientDeferred();
      if (current.section !== undefined) current.section.fixedHead = head;
      await cancelStage(current, copy, false);
    }),
  );
}

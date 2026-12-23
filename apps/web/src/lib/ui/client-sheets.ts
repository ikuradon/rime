/**
 * 接続アプリのページ（`/clients`）の、処理の入口と通知の型（docs/ui-s6-plan.md 5.1 の UI-S6a の下ごしらえ）。
 *
 * 処理（一覧・承認・縮小・切断・再開）は今の接続アプリのページと同じ関数を呼ぶ。S6a では置き場所も動作も変えない。
 * 試験用のビルドだけ、本物の入口の試験のために、作り物の処理に替えられる（S4 の `deviceEnv()` と同じ形）。
 * 権限の流れの本体（`clients.ts`・`client-*.ts`。docs/ui-s6-plan.md 4.1）は、ここから呼ぶだけで変えない。
 */
import {
  approveClient,
  continueApproval,
  copySaved,
  discardUnverifiable,
  listClients,
  logoutClient,
  newerOperations,
  reapprovalOutcome,
  restrictClient,
  resumeApprovals,
  resumeLogouts,
  savedNarrowings,
} from "./clients.ts";
import {
  revokeRange,
  revokeScope,
  setDecryptAll,
  saveGrant,
  setSignKind,
  unblockClient,
} from "./client-permissions.ts";
import type { CancelReason, PendingApproval } from "./client-pending.ts";
import { RESUMABLE, type ReapprovalState } from "./client-reapproval.ts";
import { LEGACY_IN_FLIGHT, SAVE_UNKNOWN, SAVED, UNSAVED } from "./client-approval-text.ts";
import { keepsPeerDecryption } from "./client-view.ts";
import type { ClientRow } from "./clients.ts";
import type { OnceRefusal } from "./client-once.ts";
import type { SheetGuard, SheetQuestion } from "./sheet/controller.svelte.ts";

declare const RIME_UI_HARNESS: boolean;

/** 接続アプリのページが呼ぶ処理。ふだんは今のページと同じ関数。 */
export interface ClientEnv {
  listClients: typeof listClients;
  resumeApprovals: typeof resumeApprovals;
  savedNarrowings: typeof savedNarrowings;
  newerOperations: typeof newerOperations;
  copySaved: typeof copySaved;
  reapprovalOutcome: typeof reapprovalOutcome;
  continueApproval: typeof continueApproval;
  discardUnverifiable: typeof discardUnverifiable;
  resumeLogouts: typeof resumeLogouts;
  logoutClient: typeof logoutClient;
  restrictClient: typeof restrictClient;
  approveClient: typeof approveClient;
  unblockClient: typeof unblockClient;
  saveGrant: typeof saveGrant;
  revokeRange: typeof revokeRange;
  setSignKind: typeof setSignKind;
  setDecryptAll: typeof setDecryptAll;
  revokeScope: typeof revokeScope;
}

// 呼ぶときに読む（試験の差し替え〔vi.mock〕も、そのまま効く）。
const pageEnv: ClientEnv = {
  listClients: (...args) => listClients(...args),
  resumeApprovals: (...args) => resumeApprovals(...args),
  savedNarrowings: (...args) => savedNarrowings(...args),
  newerOperations: (...args) => newerOperations(...args),
  copySaved: (...args) => copySaved(...args),
  reapprovalOutcome: (...args) => reapprovalOutcome(...args),
  continueApproval: (...args) => continueApproval(...args),
  discardUnverifiable: (...args) => discardUnverifiable(...args),
  resumeLogouts: (...args) => resumeLogouts(...args),
  logoutClient: (...args) => logoutClient(...args),
  restrictClient: (...args) => restrictClient(...args),
  approveClient: (...args) => approveClient(...args),
  unblockClient: (...args) => unblockClient(...args),
  saveGrant: (...args) => saveGrant(...args),
  revokeRange: (...args) => revokeRange(...args),
  setSignKind: (...args) => setSignKind(...args),
  setDecryptAll: (...args) => setDecryptAll(...args),
  revokeScope: (...args) => revokeScope(...args),
};

let harnessEnv: ClientEnv | undefined;

/** 試験用のビルドだけ: 本物の入口の試験で、作り物の処理を使う（docs/ui-s6-plan.md 4.3）。 */
export function useHarnessClientEnv(env: ClientEnv | undefined): void {
  if (RIME_UI_HARNESS) harnessEnv = env;
}

export function clientEnv(): ClientEnv {
  return (RIME_UI_HARNESS ? harnessEnv : undefined) ?? pageEnv;
}

/**
 * 2 段の縮小（取り消し → 残す許可の承認し直し）の様子（N2）。narrowing: 操作中。revoked: 残す許可が無く、取り消し
 * だけ。ほかは `ReapprovalState`。
 */
export type NarrowingPhase = "narrowing" | "revoked" | ReapprovalState;

/** `narrowedAt`: 自分の revoke の確定位置。`op`: 承認し直しの手元の操作（保存が消えても、同じ操作を照合できる）。 */
export interface NarrowingEntry {
  phase: NarrowingPhase;
  narrowedAt?: number;
  op?: PendingApproval;
  reason?: CancelReason;
  residue?: boolean;
  detail?: string;
  /** 保存に写しが無い・分からない（`savedNote`）。このページのメモリの写しだけで続ける。 */
  note?: string;
  /** 保存に写しがあると確かめた（単段の操作では、一覧の更新で続くと言う。PR-3）。 */
  saved?: true;
  /** 後続を、この端末のログで確かめられないまま残った provisional の写し（利用者が片付けられる。PR-3）。 */
  stuck?: true;
}

/**
 * 操作の通知を描く場所（docs/ui-s6-plan.md 1.4）。`sheet` はそのアプリのシートの中（アプリの鍵を前に置かない）、
 * `list` は一覧の上（短い鍵を前に置く）。カードと終了した接続の折りたたみには置かない（UI-S6b）。
 */
export type NoticePlace = "sheet" | "list";

/** そのアプリのシートが開いているならシート、そうでなければ一覧の上（docs/ui-s6-plan.md 1.4 の `placeOf`）。 */
export function placeOf(client: string | undefined, open: string | undefined): NoticePlace {
  return client !== undefined && client === open ? "sheet" : "list";
}

/**
 * 通知の前置きの短い鍵（申告の名前ではない。docs/ui-s6-plan.md 7 章）。今のページの `short()` のまま（`client-meta.ts` の
 * `shortKey` と違い、短い鍵もそのまま切る）。
 */
export function noticeKey(key: string): string {
  return `${key.slice(0, 8)}…${key.slice(-6)}`;
}

// ───── 接続アプリの詳細のシート（UI-S6b）: 引数、ガード、操作の確かめ、門の文 ─────

/** シートの引数 `c=`（クライアント鍵の先頭 16 桁）。 */
export const CLIENT_PARAM = /^[0-9a-f]{16}$/u;

export function clientPrefix(client: string): string {
  return client.slice(0, 16);
}

/** 送信中（G-send）の段階（docs/ui-s6-plan.md 2.1）。「中止」と呼ばない（止められない）。`stop` は持たない。 */
export function sendGuard(seq: number): SheetGuard {
  return {
    stage: `send:${seq}`,
    reason: "操作を送っている間は、下に引いても外を押しても閉じません。",
    closeLabel: "閉じる…",
    title: "閉じますか？",
    body: "閉じても、この操作は止まるとは限りません。結果は、この画面（シートを閉じている間は一覧の上）に出ます。",
    stay: "シートに戻る",
    leave: "閉じる",
    away: {
      title: "この画面を離れますか？",
      body: "離れても、この操作は止まるとは限りません。離れると、この操作の結果の通知は出ないことがあります。戻ったら「一覧を更新する」で、今の許可を確かめてください。",
      leave: "離れる",
    },
  };
}

/** 保存の状況の文が、操作ごとに違うとき（docs/ui-s6-plan.md 8 章の 4）。 */
export const SAVING_DIFFERS = "保存の状況は、操作ごとの通知のとおりです。";

const PENDING_BODY =
  "閉じても、この画面（接続アプリ）を開いている間は、一覧の上の通知から続けられます。別の画面へ移る・ページを閉じる・再読み込みすると、ページを閉じたのと同じ扱いです。";

/** 続けるボタンを持つ通知（`RESUMABLE` の様子）の、ガードに使う要約。 */
export interface ResumableNotice {
  /** operationId（無ければ narrowedAt）。 */
  id: string;
  phase: NarrowingPhase;
  /** その通知が今出している保存の状況の文（無ければ空）。 */
  saving: string;
}

/** 通知の保存の状況の文（単段: `saved` なら `SAVED`、`note` があればその文。二段: `note` だけ）。 */
export function savingText(entry: NarrowingEntry, single: boolean): string {
  if (single && entry.saved === true) return SAVED;
  return entry.note ?? "";
}

const RESUMABLE_PHASES: ReadonlySet<NarrowingPhase> = RESUMABLE;

/** 続けられる通知か（ボタンを持つ様子）。 */
export function resumable(entry: NarrowingEntry): boolean {
  return RESUMABLE_PHASES.has(entry.phase);
}

/** 未確定（G-pending）の段階。続けられる通知が一つも無ければ null（docs/ui-s6-plan.md 2.1）。 */
export function pendingGuard(notices: readonly ResumableNotice[]): SheetGuard | null {
  if (notices.length === 0) return null;
  const texts = new Set(notices.map((notice) => notice.saving));
  const [only] = texts;
  const saving = texts.size === 1 ? (only ?? "") : SAVING_DIFFERS;
  return {
    stage: `pending:${notices.map((notice) => `${notice.id}/${notice.phase}/${notice.saving}`).join("|")}`,
    reason: "操作が確定していない間は、下に引いても外を押しても閉じません。",
    closeLabel: "閉じる…",
    title: "閉じますか？",
    body: saving === "" ? PENDING_BODY : `${PENDING_BODY}${saving}`,
    stay: "シートに戻る",
    leave: "閉じる",
    allowAsk: true,
  };
}

/** ページの単位の、文書を離れる遷移の確かめの条件（`UNSAVED`・`SAVE_UNKNOWN` の通知がある。3 章）。 */
export function leaveWanted(entries: Iterable<NarrowingEntry>): boolean {
  for (const entry of entries)
    if (resumable(entry) && (entry.note === UNSAVED || entry.note === SAVE_UNKNOWN)) return true;
  return false;
}

/** 操作の確かめの段階（完全な鍵と、表示時の接続の情報）。docs/ui-s6-plan.md 2.7。 */
export function questionStage(row: ClientRow): string {
  return [
    row.client,
    row.session?.generation ?? "",
    row.session?.state ?? "",
    row.connectionSeq,
    row.blocked ? "blocked" : "",
  ].join(":");
}

/** 操作の確かめの窓の文（シートの文の一か所。docs/ui-s6-plan.md 2.7 の表）。 */
export const clientQuestions = {
  logout: (row: ClientRow): SheetQuestion => ({
    stage: questionStage(row),
    title: "このアプリを切断しますか？",
    body: "このアプリからの署名の依頼を止め、サーバの記録も切断にします。つなぎ直すには、あらためて承認が必要です。",
    stay: "やめる",
    leave: "切断する",
    changed:
      "このアプリの接続が変わったため、切断の確認を閉じました。一覧を確かめてから、もう一度操作してください。",
  }),
  block: (row: ClientRow, shared: boolean): SheetQuestion => ({
    stage: questionStage(row),
    title: "このアプリをブロックしますか？",
    body: `このアプリの許可を取り消し、サーバにブロックを要求します。もう一度使うには、ブロックを解除して承認し直してください。${shared ? "" : LEGACY_IN_FLIGHT}`,
    stay: "やめる",
    leave: "ブロックする",
  }),
  /**
   * 付ける前の警告。範囲（すべての相手・古い DM・自分宛てのデータ）と、お金の危険、戻せないことを先に言う。相手を決めた
   * 復号の許可があれば、まとめることも言う。
   */
  decryptAll: (row: ClientRow): SheetQuestion => ({
    stage: questionStage(row),
    title: "DM の読み取りを許可しますか？",
    body: `許可すると、このアプリは、あなたの DM をすべて、確認なしで読めるようになります。これまでの古い DM も、これから届く DM も、どの相手とのものも含みます。あなたが自分宛てに暗号化したデータ（下書き・設定・ウォレットの情報など）も読めます。ウォレットの鍵・トークン・接続情報を読めるアプリは、あなたの署名がなくても、残高を使える場合があります。許可するのは読み取りだけで、DM を送ることや署名は、今までどおりです。あとで取り消せますが、それまでに読まれた内容は取り戻せません。${keepsPeerDecryption(row) ? "相手を決めて許可した復号は、この許可にまとめます。この許可を取り消した後は、どの相手の分も、もう一度確認します。" : ""}`,
    stay: "やめる",
    leave: "読み取りを許可する",
    changed:
      "このアプリの接続が変わったため、DM の読み取りの確認を閉じました。一覧を確かめてから、もう一度操作してください。",
  }),
};

/** 門（docs/ui-s6-plan.md 2.3 の 1・2）が新しい操作を送らなかった理由の文。 */
export const ONCE_TEXT: Record<Exclude<OnceRefusal, "stale">, string> = {
  running: "このアプリへの前の操作を、この画面でまだ送っています。終わるまで待ってください。",
  pending: "前の操作の結果をまだ確かめられていません。",
  unreadable:
    "この端末の記録を読めないため、新しい操作を止めています。「確かめる」でもう一度読みます。",
  "locks-unavailable":
    "このブラウザでは Web Locks を使えません。対応するブラウザで接続アプリの一覧を開き直し、状態を確認してから操作を再開してください。",
};

/** 最初の試みの H を書けず、何も送らなかった（操作を始めていない）。 */
export const MARK_NOT_STARTED = "この端末に記録できなかったため、操作を始めませんでした。";

/**
 * 切断で最初の H を書けなかった（切断の写しはその前に保存してあるので「始めませんでした」とは言わない。5.2.1 の 3）。
 */
export const MARK_LOGOUT_UNSENT =
  "この端末に記録できなかったため、切断の記録は送りませんでした。切断はこの端末に保存してあるので、「切断を再試行する」か、次にこの画面を開いたときに続けます。";

/** 前の試みを送った後、次の試みの H を書けなかった（「始めませんでした」とは言わない）。 */
export const MARK_LATER_UNSENT =
  "この端末に記録できなかったため、続きの送信をやめました。前の操作が記録されたかは確かめられません。今の許可は一覧で確かめてください。";

export const MARK_CHECK_UNSAVED =
  "前の操作の照合結果をこの端末に保存できませんでした。「確かめる」で、もう一度保存を試せます。";

/** 「確かめる」で外した印の、操作の状態の文（L73。観測した記録の結果だけを言う）。 */
export const MARK_OUTCOME_TEXT = {
  recorded: "前の操作は、権限の記録に書かれました。今の状態は一覧で確かめてください。",
  not_recorded:
    "前の操作は、権限の記録に書かれていません（許可は変えていません）。一覧を確かめてから、もう一度操作してください。",
  unknown: "前の操作が記録されたかは確かめられません。今の許可は一覧で確かめてください。",
} as const;

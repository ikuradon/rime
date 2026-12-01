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
  saveGrant,
  setSignKind,
  unblockClient,
} from "./client-permissions.ts";
import type { CancelReason, PendingApproval } from "./client-pending.ts";
import type { ReapprovalState } from "./client-reapproval.ts";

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
 * 操作の通知を描く場所（docs/ui-s6-plan.md 1.4）。S6a では今の場所のまま: `card` は行のカードの中（アプリの鍵を
 * 前に置かない）、`list` は一覧の上（短い鍵を前に置く）。
 */
export type NoticePlace = "card" | "list";

/**
 * 通知の前置きの短い鍵（申告の名前ではない。docs/ui-s6-plan.md 7 章）。今のページの `short()` のまま（`client-meta.ts` の
 * `shortKey` と違い、短い鍵もそのまま切る）。
 */
export function noticeKey(key: string): string {
  return `${key.slice(0, 8)}…${key.slice(-6)}`;
}

import type { JobOutcome } from "@rime/api-types";
import type { ApprovalDisplay, ConfirmedHistory, SharedState } from "../sync/shared-types.ts";
import { openOutcome } from "../sync/reconcile.ts";
import { isDecryption } from "../sync/shared-wire.ts";
import { historyFromOutcome, historyRetention } from "../sync/shared-state.ts";
import { sanitizeName } from "./client-meta.ts";
import { kindName } from "./kinds.ts";

/**
 * 署名・暗号の履歴の表示用の組み立て（設計 5.3）。端末の暗号化ログと、サーバの確定結果とを照合できた行だけを出す。
 * ログの確定の要約（`history`）は世代交代のときにしか作られないので、その後の要求は、候補と outcome をここで照合する。
 * 承認待ち（まだ結果がない）は成功に数えず、別の欄に出す。要求の中身・メッセージ本文・秘密は持たない。
 */

/** 画面に出す履歴の長さ。ログの状態の保持と同じ値。 */
export const HISTORY_HOURS = historyRetention / 3600;

export type HistoryKind = "automatic" | "manual" | "denied" | "replay" | "failed" | "expired";
export type HistoryTone = "vio" | "ok" | "danger" | "warn" | "plain";

export const HISTORY_LABELS: Readonly<Record<HistoryKind, { text: string; tone: HistoryTone }>> = {
  automatic: { text: "自動", tone: "vio" },
  manual: { text: "確認して許可", tone: "ok" },
  denied: { text: "拒否", tone: "danger" },
  replay: { text: "再公開", tone: "plain" },
  failed: { text: "失敗", tone: "warn" },
  expired: { text: "期限切れ", tone: "warn" },
};

export interface HistoryApp {
  /** 申告された名前（無害化済み）。なければ null。常に「未検証」と一緒に出す。 */
  name: string | null;
  client: string;
}

export interface HistoryRow {
  id: string;
  at: number;
  app: HistoryApp;
  what: string;
  note: string;
  kind: HistoryKind;
}

export interface PendingRow {
  id: string;
  app: HistoryApp;
  what: string;
  deadline: number;
}

export interface HistoryView {
  pending: PendingRow[];
  rows: HistoryRow[];
}

function appOf(client: string, display: ApprovalDisplay): HistoryApp {
  return { name: sanitizeName(display.clientMetadata?.name), client };
}

/** 何をしたか。種類の名前は表示用の対応表で、付与の判断には使わない。 */
export function whatText(display: ApprovalDisplay): { what: string; note: string } {
  const { method, eventKind, recipient } = display;
  switch (method) {
    case "sign_event":
      return { what: eventKind === undefined ? "署名" : kindName(eventKind), note: "署名" };
    case "connect":
      return { what: "接続", note: "接続" };
    case "get_public_key":
      return { what: "公開鍵の問い合わせ", note: "公開鍵の問い合わせ" };
    case "ping":
      return { what: "応答の確認", note: "応答の確認" };
    case "switch_relays":
      return { what: "リレーの問い合わせ", note: "リレーの問い合わせ" };
    case "logout":
      return { what: "切断", note: "アプリからの切断" };
    case "nip44_encrypt":
    case "nip04_encrypt":
      return {
        what: method === "nip44_encrypt" && recipient === "other" ? "DM の暗号化" : "暗号化",
        note: recipient === "other" ? "暗号化 · 他人宛て" : "暗号化 · 自分宛て",
      };
    case "nip44_decrypt":
    case "nip04_decrypt":
      return { what: "復号", note: "復号" };
    default:
      return { what: "要求", note: "要求" };
  }
}

/** ジョブごとの、サーバの結果。 */
export type Outcomes = ReadonlyMap<string, JobOutcome>;

/** 結果をサーバに尋ねる要求。まだ待っているかもしれないものを先に、あとは新しい順。 */
export function unconfirmedJobs(shared: SharedState, now: number): string[] {
  const jobs = new Map<string, { at: number; waiting: boolean }>();
  const add = (job: string, at: number, waiting: boolean) => {
    if (at < now - historyRetention || shared.history.has(job)) return;
    const known = jobs.get(job);
    jobs.set(job, {
      at: Math.max(at, known?.at ?? 0),
      waiting: waiting && known?.waiting !== false,
    });
  };
  for (const { record, createdAt } of shared.historyCandidates.values())
    add(record.jobId, createdAt, false);
  for (const [key, { record, createdAt }] of shared.pendingApprovals)
    add(record.jobId, createdAt, record.validUntilMax > now && !shared.choices.has(key));
  return [...jobs]
    .toSorted(([, a], [, b]) => Number(b.waiting) - Number(a.waiting) || b.at - a.at)
    .map(([job]) => job);
}

function confirmedHistory(shared: SharedState, outcomes: Outcomes): Map<string, ConfirmedHistory> {
  const confirmed = new Map(shared.history);
  for (const candidate of [
    ...shared.historyCandidates.values(),
    ...shared.pendingApprovals.values(),
  ]) {
    const { jobId } = candidate.record;
    const outcome = outcomes.get(jobId);
    const row = outcome === undefined ? undefined : historyFromOutcome(candidate, outcome);
    if (row !== undefined && !confirmed.has(jobId)) confirmed.set(jobId, row);
  }
  return confirmed;
}

/** 待っていることも、期限も、サーバの答えだけから言う（記録にあるのは、期限の上限）。 */
function pendingRows(shared: SharedState, now: number, outcomes: Outcomes): PendingRow[] {
  const pending: PendingRow[] = [];
  for (const [key, { record }] of shared.pendingApprovals) {
    const outcome = outcomes.get(record.jobId);
    const wait = outcome?.approval;
    if (
      !openOutcome(outcome) ||
      wait?.fence !== record.approvalFence ||
      wait.deadline <= now ||
      shared.choices.has(key)
    )
      continue;
    pending.push({
      id: key,
      app: appOf(record.client, record.display),
      what: whatText(record.display).what,
      deadline: wait.deadline,
    });
  }
  return pending.toSorted((a, b) => a.deadline - b.deadline);
}

/** 期限が切れた依頼で、何をしていないか。復号や暗号化を署名と呼ばない。 */
function undone(method: string, chosen: boolean): string {
  if (isDecryption(method))
    return chosen ? "復号した内容は届けていません。" : "復号はしていません。";
  if (method.endsWith("_encrypt"))
    return chosen ? "暗号化した内容は届けていません。" : "暗号化はしていません。";
  if (method === "sign_event") return chosen ? "署名は届けていません。" : "署名はしていません。";
  return chosen ? "結果は届けていません。" : "要求は実行していません。";
}

function rowOf(id: string, confirmed: ConfirmedHistory, chosen: boolean): HistoryRow {
  const { record, occurredAt } = confirmed;
  const { what, note } = whatText(record.display);
  const app = appOf(record.client, record.display);
  if (record.kind === "approval_pending") {
    return {
      id,
      at: occurredAt,
      app,
      what,
      note: `${chosen ? "判断を処理し終える前に" : "確認されないまま"}期限が切れました。${undone(record.display.method, chosen)}`,
      kind: "expired",
    };
  }
  if (record.result === "denied")
    return {
      id,
      at: occurredAt,
      app,
      what,
      note: `${record.mode === "manual" ? "要求を拒否しました" : "Rime が自動で断りました"}（アプリにはエラーが返りました）`,
      kind: "denied",
    };
  if (record.result === "error")
    return {
      id,
      at: occurredAt,
      app,
      what,
      note: `${note} · 処理できませんでした`,
      kind: "failed",
    };
  if (record.mode === "replay")
    return { id, at: occurredAt, app, what, note: "同じ応答をもう一度送りました", kind: "replay" };
  return {
    id,
    at: occurredAt,
    app,
    what,
    note,
    kind: record.mode === "automatic" ? "automatic" : "manual",
  };
}

/**
 * - 結果が確定した行（自動・確認して許可・拒否・再公開・失敗・承認期限切れ）を新しい順に。
 * - 承認待ちは、まだ判断も期限切れもなく、期限内のものだけ。成功には数えない。
 */
export function historyView(
  shared: SharedState | undefined,
  now: number,
  outcomes: Outcomes = new Map(),
): HistoryView {
  if (shared === undefined) return { pending: [], rows: [] };
  const chosen = new Set([...shared.choices.values()].map(({ record }) => record.jobId));
  const rows = [...confirmedHistory(shared, outcomes)]
    .filter(([, { occurredAt }]) => occurredAt >= now - historyRetention)
    .map(([id, confirmed]) => rowOf(id, confirmed, chosen.has(id)));
  return {
    pending: pendingRows(shared, now, outcomes),
    rows: rows.toSorted((a, b) => b.at - a.at),
  };
}

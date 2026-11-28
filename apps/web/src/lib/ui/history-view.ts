import type { ApprovalDisplay, ConfirmedHistory, SharedState } from "../sync/shared-types.ts";
import { historyRetention } from "../sync/shared-state.ts";
import { sanitizeName } from "./client-meta.ts";
import { kindName } from "./kinds.ts";

/**
 * 署名・暗号の履歴の表示用の組み立て（設計 5.3）。端末の暗号化ログがサーバの確定結果と照合した行だけを読む。
 * 承認待ち（まだ結果がない）は成功に数えず、別の欄に出す。要求の中身・メッセージ本文・秘密は持たない。
 */

/** 端末に残す履歴の長さ（秒）。ログの状態の保持と同じ値。 */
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
      return { what: "接続", note: "接続の承認" };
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

function pendingRows(shared: SharedState, now: number): PendingRow[] {
  const pending: PendingRow[] = [];
  for (const [key, wait] of shared.pendingApprovals) {
    const { record } = wait;
    if (shared.choices.has(key) || record.validUntilMax <= now) continue;
    // 期限切れの行がすでに履歴に確定している待ちは、二重に出さない。
    if (shared.history.has(record.jobId)) continue;
    pending.push({
      id: key,
      app: appOf(record.client, record.display),
      what: whatText(record.display).what,
      deadline: record.validUntilMax,
    });
  }
  return pending.toSorted((a, b) => a.deadline - b.deadline);
}

function rowOf(id: string, confirmed: ConfirmedHistory): HistoryRow {
  const { record, occurredAt } = confirmed;
  const { what, note } = whatText(record.display);
  const app = appOf(record.client, record.display);
  if (record.kind === "approval_pending") {
    return {
      id,
      at: occurredAt,
      app,
      what,
      note: "確認されないまま期限が切れました。署名はしていません。",
      kind: "expired",
    };
  }
  if (record.result === "denied")
    return {
      id,
      at: occurredAt,
      app,
      what,
      note: "要求を拒否しました（アプリにはエラーが返りました）",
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
export function historyView(shared: SharedState | undefined, now: number): HistoryView {
  if (shared === undefined) return { pending: [], rows: [] };
  const rows = [...shared.history].map(([id, confirmed]) => rowOf(id, confirmed));
  return {
    pending: pendingRows(shared, now),
    rows: rows.toSorted((a, b) => b.at - a.at),
  };
}

import { WorkerDiagnostics, type Connection } from "../storage/index.ts";

/**
 * 端末の保存領域（IndexedDB）との接続が失われた例外の分類。iOS の WebKit は、アプリを裏に回したあとなどに
 * ネットワークプロセスを失うと `UnknownError`（接続の喪失）や、古い接続の `InvalidStateError`（閉じつつある）を返し、
 * 古い版ではページを読み込み直すまで開き直せない。分類は例外の型の名前だけで行い（閉じつつある接続の
 * `InvalidStateError` だけ、メッセージを読んで他の `InvalidStateError` と区別する）、メッセージは出さない。
 */
export type StorageLostName = "UnknownError" | "InvalidStateError";

const CLOSING = /connection is closing/iu;

export function storageLost(error: unknown): StorageLostName | undefined {
  if (!(error instanceof DOMException)) return undefined;
  if (error.name === "UnknownError") return "UnknownError";
  if (error.name === "InvalidStateError" && CLOSING.test(error.message)) return "InvalidStateError";
  return undefined;
}

/** 保存領域が失われたときのキットの画面の文。公開できたかどうかは言い切らない（L73）。 */
export const KIT_STORAGE_LOST =
  "この端末の保存領域に接続できませんでした。キットの権限ログを公開できたかは、まだ確認できていません。再読み込みして、もう一度お試しください。";

/** 保存領域の喪失なら、型の名前と固定の印だけを端末内の診断に残す。失敗しても元の失敗を隠さない。 */
export function recordStorageLost(db: Connection, error: unknown): void {
  const errorName = storageLost(error);
  if (errorName === undefined) return;
  try {
    new WorkerDiagnostics(db).local("storage-lost", { result: "failed", errorName });
  } catch {
    // 記録の失敗で本来の失敗を隠さない。
  }
}

import type { ConfirmedHistory } from "../sync/shared-types.ts";

/** 「最後に使った日時」（5.6）。この端末が照合した履歴の中で、成功した新規の署名・暗号の最大時刻と、そのメソッド。 */
export interface LastUsed {
  at: number;
  method: string;
  eventKind?: number;
}

/** 数える操作（5.6: 署名・暗号化・復号）。connect・ping・get_public_key・switch_relays などの制御は数えない。 */
const USES = new Set([
  "sign_event",
  "nip44_encrypt",
  "nip44_decrypt",
  "nip04_encrypt",
  "nip04_decrypt",
]);

/**
 * この端末の検証済みの履歴（`shared.history`）で確認できた範囲だけ。再公開・拒否・失敗を除く。
 * まだ候補のまま（outcome と照合していない）の操作と、履歴の表示期間より前の利用は数えない（画面に注記する）。
 */
export function lastUsedOf(
  history: ReadonlyMap<string, ConfirmedHistory> | undefined,
): Map<string, LastUsed> {
  const last = new Map<string, LastUsed>();
  for (const { record: entry, occurredAt } of history?.values() ?? []) {
    if (
      entry.kind !== "job_history" ||
      entry.result !== "ok" ||
      entry.mode === "replay" ||
      !USES.has(entry.display.method)
    )
      continue;
    const previous = last.get(entry.client);
    if (previous !== undefined && previous.at >= occurredAt) continue;
    last.set(entry.client, {
      at: occurredAt,
      method: entry.display.method,
      ...(entry.display.eventKind === undefined ? {} : { eventKind: entry.display.eventKind }),
    });
  }
  return last;
}

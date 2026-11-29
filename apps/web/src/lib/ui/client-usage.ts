import type { PermissionSnapshot } from "../sync/index.ts";

/** 「最後に使った日時」（5.6）。この端末が照合した履歴の中で、成功した新規の署名・暗号の最大時刻と、そのメソッド。 */
export interface LastUsed {
  at: number;
  method: string;
  eventKind?: number;
}

/** 接続・再公開・拒否・失敗を除く。履歴の表示期間より前の利用はまだ持ち越さない（記録なし）。 */
export function lastUsedOf(snapshot: PermissionSnapshot): Map<string, LastUsed> {
  const last = new Map<string, LastUsed>();
  for (const { record: entry, occurredAt } of snapshot.shared?.history.values() ?? []) {
    if (
      entry.kind !== "job_history" ||
      entry.result !== "ok" ||
      entry.mode === "replay" ||
      entry.display.method === "connect"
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

import type { HistoryRow } from "./history-view.ts";
import { dayLabel } from "./audit-text.ts";

export interface HistoryGroup {
  label: string;
  key: string;
  rows: HistoryRow[];
}

/** 日ごとのまとまり（きょう・きのう・それ以前）。行は新しい順に並んでいる前提。 */
export function groupLabelFor(rows: readonly HistoryRow[], now: number): HistoryGroup[] {
  const groups: HistoryGroup[] = [];
  for (const row of rows) {
    const label = dayLabel(row.at, now);
    const current = groups.at(-1);
    if (current?.label === label) current.rows.push(row);
    else groups.push({ label, key: row.id, rows: [row] });
  }
  return groups;
}

// t511（M1）: 保存の印を、診断の文の先頭の行にする。今の印（`storage/write-marks.ts` の Web Lock）と、停止を見た文脈が
// 残した行（`storage/write-snapshot.ts`）の二つから作る。スマホで読めるように、一件を数行に分ける。
import { sortWriteMarks, type WriteMark } from "../../lib/storage/index.ts";
import type { Diagnostic } from "../../lib/worker/diagnostics.ts";

/** A build ID is the time of the build unless it was set to something else. */
export function buildLabel(id: string | undefined): string {
  if (id === undefined) return "不明";
  return /^\d{13}$/u.test(id) ? new Date(Number(id)).toISOString() : id;
}

function iso(at: number): string {
  return new Date(at).toISOString();
}

interface Shown {
  context: "page" | "sw" | undefined;
  instance: string | undefined;
  label: string | undefined;
  stores: string | undefined;
  since: number | undefined;
  build: string | undefined;
}

/** The last time the context itself wrote a diagnostics row. */
function lastRow(rows: readonly Diagnostic[], instance: string | undefined): number | undefined {
  if (instance === undefined) return undefined;
  const times = rows.filter((row) => row.doc === instance || row.run === instance);
  return times.length === 0 ? undefined : Math.max(...times.map((row) => row.at));
}

/** `at`: when the marks were read, now or at the time of the recorded stall. */
function markLines(mark: Shown, at: number, rows: readonly Diagnostic[]): string[] {
  const name = mark.context === "sw" ? "サービスワーカー" : "画面";
  const { since } = mark;
  const age = since === undefined ? "-" : `${Math.round((at - since) / 1000)} 秒`;
  const seen = lastRow(rows, mark.instance);
  return [
    `  ${name} label=${mark.label ?? "-"} stores=${mark.stores ?? "-"}`,
    `    開始 ${since === undefined ? "-" : iso(since)}（経過 ${age}）`,
    `    id=${mark.instance ?? "-"} 版=${buildLabel(mark.build)}`,
    `    この文脈が最後に記録を書いた時刻 ${seen === undefined ? "不明" : iso(seen)}`,
  ];
}

function liveLines(marks: readonly WriteMark[], rows: readonly Diagnostic[], now: number) {
  const { holders, waiting } = sortWriteMarks(marks, now);
  const block = (title: string, list: readonly WriteMark[]): string[] =>
    list.length === 0
      ? []
      : [
          "",
          title,
          ...list.flatMap((mark) =>
            markLines({ ...mark, label: mark.label, build: mark.build }, now, rows),
          ),
        ];
  return [
    ...block("今、保存を持っているもの（始まって終わっていない書き込み）", holders),
    ...block("今、待っている書き込み（始まっていない）", waiting),
  ];
}

/** The mark fields of a recorded row, for the list of rows. */
export function markRowFields(row: Diagnostic): [string, string | undefined][] {
  const { holder, holderId, clientId, label, since } = row;
  return [
    ["holder", holder],
    ["holderId", holderId],
    ["clientId", clientId],
    ["label", label],
    ["since", since === undefined ? undefined : iso(since)],
  ];
}

function recordedMark(row: Diagnostic): Shown {
  const { holder, holderId, label, stores, since, build } = row;
  return { context: holder, instance: holderId, label, stores, since, build };
}

function snapshotLines(snapshot: Diagnostic, rows: readonly Diagnostic[]): string[] {
  const of = (event: Diagnostic["event"]): string[] =>
    rows
      .filter((row) => row.event === event && row.attempt === snapshot.attempt)
      .flatMap((row) => markLines(recordedMark(row), snapshot.at, rows));
  const started = of("write-started");
  const queued = of("write-queued");
  const none =
    queued.length > 0
      ? "保存を持っていたもの: 始まった書き込みの記録はありません（待っていた書き込みだけがあります）"
      : "保存を持っていたもの: 始まった書き込みも、待っていた書き込みもありません";
  return [
    "",
    `保存の停止の記録 ${iso(snapshot.at)}`,
    ...(started.length === 0
      ? [none]
      : ["保存を持っていたもの（始まって終わっていない書き込み）", ...started]),
    ...(queued.length === 0 ? [] : ["待っていた書き込み（始まっていない）", ...queued]),
  ];
}

/** The newest recorded stall, and before it the newest one with a holder if that is another. */
function recordedLines(rows: readonly Diagnostic[]): string[] {
  const snapshots = rows.filter((row) => row.event === "write-snapshot");
  const newest = snapshots.at(-1);
  if (newest === undefined) return [];
  const held = snapshots.findLast((row) => (row.count ?? 0) > 0);
  const shown = held === undefined || held === newest ? [newest] : [held, newest];
  return shown.flatMap((snapshot) => snapshotLines(snapshot, rows));
}

/** Who holds now and who held at the recorded stall. Empty when there is neither. */
export function writeMarkLines(
  marks: readonly WriteMark[],
  rows: readonly Diagnostic[],
  now: number,
): string[] {
  const lines = [...liveLines(marks, rows, now), ...recordedLines(rows)];
  return lines.length === 0 ? [] : [...lines, ""];
}

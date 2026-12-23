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

/**
 * The latest time a row shows its writer was running. A `sw-event-held` row keeps the start of the hold in `at` and is
 * rewritten with its age; a folded row keeps its first `at` and has the last one in `lastAt`.
 */
function shownRunning({ event, at, durationMs, lastAt }: Diagnostic): number {
  return event === "sw-event-held" ? at + (durationMs ?? 0) : (lastAt ?? at);
}

/** The last time the rows that are left show the context running: a lower bound. */
function lastRow(rows: readonly Diagnostic[], instance: string | undefined): number | undefined {
  if (instance === undefined) return undefined;
  const times = rows.filter((row) => row.doc === instance || row.run === instance);
  return times.length === 0 ? undefined : Math.max(...times.map((row) => shownRunning(row)));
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
    `    残っている記録で確かめられる最後の時刻 ${seen === undefined ? "なし" : iso(seen)}（これより後も動いていた可能性があります）`,
  ];
}

/** Why an empty holder list does not say that nobody holds. */
const BLIND_SPOTS = [
  "  持ち主がいないとは限りません。待っているものが、止まったままデータベースを持っていることがあります。",
  "  書き込みを頼んだ直後に止まったものと、この版より前の画面・サービスワーカーは出ません。",
];

/**
 * A context that stops keeps its mark even after the database has ended its write. So a started mark names a holder
 * only while another write waits; with none it is shown as a mark that may be left over.
 */
const LEFT_OVER = [
  "  止まった画面・サービスワーカーの印は、データベースがその書き込みを終わらせた後も残ります。",
  "  持ち主と言えるのは、待っている書き込みがあるときだけです。",
];

function liveLines(marks: readonly WriteMark[], rows: readonly Diagnostic[], now: number) {
  const { holders, waiting } = sortWriteMarks(marks, now);
  const block = (title: string, list: readonly WriteMark[]): string[] =>
    list.length === 0
      ? []
      : [
          "",
          title,
          ...(list === holders ? LEFT_OVER : []),
          ...list.flatMap((mark) =>
            markLines({ ...mark, label: mark.label, build: mark.build }, now, rows),
          ),
        ];
  return [
    ...(holders.length === 0 && waiting.length > 0
      ? ["", "今、始まって終わっていない書き込みは見えません", ...BLIND_SPOTS]
      : []),
    ...block(
      waiting.length > 0
        ? "今、保存を持っているもの（始まって終わっていない書き込み）"
        : "今、始まって終わっていない書き込みの印（待っている書き込みはありません。残った印かもしれません）",
      holders,
    ),
    ...block("今、待っている書き込み（始まっていない）", waiting),
  ];
}

/** The mark fields of a recorded row, for the list of rows. */
export function markRowFields(row: Diagnostic): [string, string | undefined][] {
  const { holder, holderId, clientId, label, since, asleepMs } = row;
  return [
    ["holder", holder],
    ["holderId", holderId],
    ["clientId", clientId],
    ["label", label],
    ["since", since === undefined ? undefined : iso(since)],
    ["asleepMs", asleepMs?.toString()],
  ];
}

function recordedMark(row: Diagnostic): Shown {
  const { holder, holderId, label, stores, since, build } = row;
  return { context: holder, instance: holderId, label, stores, since, build };
}

function outcomeOf(snapshot: Diagnostic, rows: readonly Diagnostic[]): Diagnostic | undefined {
  return rows.findLast((row) => row.event === "write-waited" && row.attempt === snapshot.attempt);
}

/** How the write that saw the stall left the queue. */
function outcomeLines(outcome: Diagnostic | undefined, queued: boolean): string[] {
  if (outcome === undefined)
    return queued ? ["  待っていた書き込みがその後どうなったかの記録はありません"] : [];
  const seconds = Math.round((outcome.durationMs ?? 0) / 1000);
  const asleep = Math.round((outcome.asleepMs ?? 0) / 1000);
  return [
    outcome.result === "ok"
      ? `  この停止を記録した書き込みは ${seconds} 秒待って始まりました`
      : `  この停止を記録した書き込みは、始まらないまま ${seconds} 秒で中止されました`,
    ...(asleep === 0
      ? []
      : [`  うち ${asleep} 秒はスリープなどで動いていませんでした（保存の停止とは限りません）`]),
  ];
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
  const held =
    queued.length > 0
      ? "保存を持っていたもの（始まって終わっていない書き込み）"
      : "始まって終わっていない書き込みの印（待っている書き込みはありませんでした。残った印かもしれません）";
  return [
    "",
    `保存の停止の記録 ${iso(snapshot.at)}`,
    ...outcomeLines(outcomeOf(snapshot, rows), queued.length > 0),
    ...(started.length === 0 ? [none, ...BLIND_SPOTS] : [held, ...LEFT_OVER, ...started]),
    ...(queued.length === 0 ? [] : ["待っていた書き込み（始まっていない）", ...queued]),
  ];
}

/** How long a recorded stall lasted. Unless its write is known to have started, or slept, it has no end. */
function stallLength(snapshot: Diagnostic, rows: readonly Diagnostic[]): number {
  const outcome = outcomeOf(snapshot, rows);
  const { result, durationMs = 0, asleepMs = 0 } = outcome ?? {};
  return result === "ok" || asleepMs > 0 ? durationMs - asleepMs : Number.POSITIVE_INFINITY;
}

/** The longer stall; of two as long, the one with a holder, then the newer. */
function longer(a: Diagnostic, b: Diagnostic, rows: readonly Diagnostic[]): Diagnostic {
  const [first, second] = [stallLength(a, rows), stallLength(b, rows)];
  if (first !== second) return first > second ? a : b;
  return (a.count ?? 0) > 0 && (b.count ?? 0) === 0 ? a : b;
}

/** The longest recorded stall, and after it the newest one if that is another. */
function recordedLines(rows: readonly Diagnostic[]): string[] {
  const snapshots = rows.filter((row) => row.event === "write-snapshot");
  const newest = snapshots.at(-1);
  if (newest === undefined) return [];
  let longest = newest;
  for (const snapshot of snapshots.toReversed()) longest = longer(snapshot, longest, rows);
  const shown = longest === newest ? [newest] : [longest, newest];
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

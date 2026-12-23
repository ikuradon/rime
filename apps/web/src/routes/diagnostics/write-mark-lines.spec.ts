// t511: what the diagnostics text says about who held storage. It must not make a running holder look silent, or
// read as if nobody held when the holder cannot be seen.
import { expect, test } from "vite-plus/test";
import type { WriteMark } from "../../lib/storage/index.ts";
import type { Diagnostic } from "../../lib/worker/diagnostics.ts";
import { writeMarkLines } from "./write-mark-lines.ts";

const START = 1_700_000_000_000;
const worker = "11111111-1111-4111-8111-111111111111";
const reader = "22222222-2222-4222-8222-222222222222";
const iso = (at: number): string => new Date(at).toISOString();

function row(event: Diagnostic["event"], at: number, fields: Partial<Diagnostic> = {}): Diagnostic {
  return { event, at, attempt: crypto.randomUUID(), ...fields };
}

/** A recorded stall at `at`: a snapshot, its holder if any, and one waiting write. */
function stall(at: number, holder?: string, attempt = crypto.randomUUID()): Diagnostic[] {
  const mark = { attempt, holder: "page" as const, stores: "meta", since: at - 3000 };
  return [
    row("write-snapshot", at, { attempt, doc: reader, count: holder === undefined ? 0 : 1 }),
    ...(holder === undefined ? [] : [row("write-started", at, { ...mark, holderId: holder })]),
    row("write-queued", at, { ...mark, holderId: reader }),
  ];
}

test("a worker that rewrites its held row is shown as running up to that rewrite, as a lower bound", () => {
  const held = row("sw-event-held", START, { run: worker, durationMs: 18_000 });
  const mark: WriteMark = {
    context: "sw",
    instance: worker,
    stores: "meta",
    state: "started",
    since: START,
  };
  const text = writeMarkLines([mark], [held], START + 28_000).join("\n");
  expect(text).toContain(`確かめられる最後の時刻 ${iso(START + 18_000)}`);
  expect(text).toContain("これより後も動いていた可能性があります");
});

test("a waiting write is listed only after 2 s, and no started write is not said without its blind spots", () => {
  const waiting: WriteMark = {
    context: "page",
    instance: reader,
    stores: "meta",
    state: "waiting",
    since: START,
  };
  expect(writeMarkLines([waiting], [], START + 1000)).toEqual([]);
  const live = writeMarkLines([waiting], [], START + 2000).join("\n");
  expect(live).toContain("持ち主がいないとは限りません");
  const recorded = writeMarkLines([], stall(START), START).join("\n");
  expect(recorded).toContain("持ち主がいないとは限りません");
});

test("a later short wait does not push the longer stall off the top", () => {
  const real = stall(START, worker);
  const attempt = crypto.randomUUID();
  const short = stall(START + 60_000, undefined, attempt);
  const ended = row("write-waited", START + 60_500, {
    attempt,
    result: "ok",
    durationMs: 2500,
  });
  const text = writeMarkLines([], [...real, ...short, ended], START + 90_000).join("\n");
  expect(text.indexOf(`保存の停止の記録 ${iso(START)}`)).toBeGreaterThanOrEqual(0);
  expect(text.indexOf(`保存の停止の記録 ${iso(START)}`)).toBeLessThan(
    text.indexOf(`保存の停止の記録 ${iso(START + 60_000)}`),
  );
  expect(text).toContain("3 秒待って始まりました");
});

test("with no write waiting, a started mark is not said to hold storage: it may be left over", () => {
  const mark: WriteMark = {
    context: "page",
    instance: worker,
    stores: "meta",
    state: "started",
    since: START,
  };
  const live = writeMarkLines([mark], [], START + 10_000).join("\n");
  const attempt = crypto.randomUUID();
  const snapshot = stall(START, worker, attempt).filter(({ event }) => event !== "write-queued");
  const recorded = writeMarkLines([], snapshot, START).join("\n");
  for (const text of [live, recorded]) {
    expect(text).toContain("残った印かもしれません");
    expect(text).not.toMatch(/保存を持ってい(る|た)もの/u);
  }
});

test("t556: a wait that was mostly sleep says so, and does not hide a real stop", () => {
  const attempt = crypto.randomUUID();
  const slept = [
    ...stall(START, undefined, attempt),
    row("write-waited", START + 100, {
      attempt,
      result: "failed",
      durationMs: 164_000,
      asleepMs: 161_950,
    }),
  ];
  const real = stall(START - 60_000);
  const text = writeMarkLines([], [...real, ...slept], START + 90_000).join("\n");
  expect(text).toContain(`保存の停止の記録 ${iso(START - 60_000)}`);
  const alone = writeMarkLines([], slept, START + 90_000).join("\n");
  expect(alone).toContain("始まらないまま 164 秒で中止されました");
  expect(alone).toContain("うち 162 秒はスリープなどで動いていませんでした");
});

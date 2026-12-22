// oxlint-disable eslint/max-lines-per-function -- each case renders the panel over a stalled database
// B1 (t420 section 5 item 2): when IndexedDB never answers, the diagnostics panel shows the SW lines, how long it
// has been reading, and then that the storage does not answer. 更新 never leaves it blank.
import { cleanup, render, screen } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { tick } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { Connection } from "../../lib/storage/connection.ts";
import { STALL_JOURNAL_KEY } from "../../lib/storage/stall-journal.ts";
import {
  diagnosticsDatabase,
  freshFactory,
  rawPut,
  stallTransactions,
  type TransactionStall,
  writeMarksDatabase,
} from "../../lib/storage/test-support.ts";
import { STORES } from "../../lib/storage/schema.ts";
import { READ_STALLED_NOTICE } from "../../lib/ui/storage-stall.ts";
import { WorkerDiagnostics } from "../../lib/worker/diagnostics.ts";

vi.mock("$app/state", () => ({ page: { url: new URL("https://rime.example/diagnostics") } }));
vi.mock("$app/navigation", () => ({ replaceState: vi.fn<() => void>() }));
vi.mock("$app/paths", () => ({ resolve: (url: string) => url }));

let stall: TransactionStall | undefined;
beforeEach(async () => {
  vi.stubGlobal("indexedDB", freshFactory());
  const worker = Object.assign(new EventTarget(), {
    controller: null,
    getRegistrations: () => Promise.resolve([]),
  });
  vi.stubGlobal("navigator", { serviceWorker: worker });
  localStorage.clear();
  // The databases exist already, as on the device; they stop answering afterwards.
  const db = new Connection();
  const ring = diagnosticsDatabase(db);
  await rawPut(ring, STORES.workerDiagnostics, "write-failures", 2);
  await rawPut(ring, STORES.workerDiagnostics, "write-failure-details", {
    firstAt: Date.UTC(2026, 11, 6, 1, 21, 0),
    lastAt: Date.UTC(2026, 11, 6, 1, 21, 30),
    event: "approval-found",
    error: "UnknownError",
  });
  const marks = writeMarksDatabase(db);
  await rawPut(marks, STORES.workerDiagnostics, "seeded", 0);
  marks.close();
  ring.close();
  db.close();
});
afterEach(() => {
  stall?.restore();
  stall = undefined;
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function log(): string {
  return screen.getByLabelText("サービスワーカーの記録").textContent ?? "";
}

function status(): string {
  return screen.getByRole("status").textContent ?? "";
}

test("the failure details show the first and last time, the event and the error", async () => {
  const { default: Panel } = await import("./DiagnosticsPanel.svelte");
  render(Panel, {});
  await vi.waitFor(() => {
    expect(log()).toContain("診断の書き込み失敗 2 件");
  });
  expect(log()).toContain(
    "保存済み 2 件 first=2026-12-06T01:21:00.000Z last=2026-12-06T01:21:30.000Z event=approval-found error=UnknownError",
  );
});

test(
  "a stalled database shows the SW lines, the seconds so far, then that it does not answer",
  { timeout: 20_000 },
  async () => {
    localStorage.setItem(
      STALL_JOURNAL_KEY,
      JSON.stringify([
        {
          id: crypto.randomUUID(),
          doc: crypto.randomUUID(),
          op: "mailbox-submit",
          stores: ["meta", "approval_mailbox"],
          mode: "readwrite",
          startedAt: Date.UTC(2026, 11, 6, 1, 21, 30),
          abortAt: Date.UTC(2026, 11, 6, 1, 21, 32),
        },
      ]),
    );
    stall = stallTransactions("never", () => true);
    const { default: Panel } = await import("./DiagnosticsPanel.svelte");
    render(Panel, {});
    await vi.waitFor(() => {
      expect(log()).toContain("registrations 0");
    });
    expect(status()).toMatch(/^記録を読み込み中 \d 秒$/u);
    // The journal lives outside IndexedDB.
    expect(log()).toContain(
      "2026-12-06T01:21:30.000Z storage-stalled op=mailbox-submit mode=readwrite stores=meta+approval_mailbox abortMs=2000 durationMs=- result=timeout",
    );
    await vi.waitFor(
      () => {
        expect(status()).toBe(`この端末の記録を読めませんでした。${READ_STALLED_NOTICE}`);
      },
      { timeout: 4000 },
    );
    expect(log()).toContain("診断の書き込み失敗 0 件以上（保存した件数を読めませんでした）");
    expect(log()).toContain("registrations 0");
    // 更新 shows the reading again and never empties the record.
    await userEvent.setup().click(screen.getByRole("button", { name: "更新" }));
    expect(status()).toMatch(/^記録を読み込み中 \d 秒$/u);
    expect(log()).toContain("registrations 0");
    await vi.waitFor(
      () => {
        expect(status()).toBe(`この端末の記録を読めませんでした。${READ_STALLED_NOTICE}`);
      },
      { timeout: 4000 },
    );
    expect(log()).toContain("storage-stalled op=mailbox-submit");
  },
);

// The panel counts the seconds it has been reading from `performance.now()` on a one-second interval. Both are
// driven by fake timers here, so the bound is asserted on the observable text at exact times (5 s: still
// reading; 6 s: not answering), not on how late a loaded machine happens to run the real interval.
test("a read that escapes the transaction layer turns into the not-answering state after 6 s", async () => {
  vi.spyOn(WorkerDiagnostics.prototype, "read").mockReturnValue(new Promise(() => {}));
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
  try {
    const { default: Panel } = await import("./DiagnosticsPanel.svelte");
    render(Panel, {});
    // Real timers poll here: `vi.waitFor` would advance the fake clock.
    await expect.poll(log).toContain("registrations 0");
    expect(status()).toBe("記録を読み込み中 0 秒");
    vi.advanceTimersByTime(5000);
    await tick();
    expect(status()).toBe("記録を読み込み中 5 秒");
    vi.advanceTimersByTime(1000);
    await tick();
    expect(status()).toBe(`記録の読み込みが 6 秒応答しません。${READ_STALLED_NOTICE}`);
  } finally {
    vi.useRealTimers();
  }
});

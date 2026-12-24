import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  CHECK_MS,
  isLoadFailure,
  QUICK_CHECKS,
  RELOAD_GAP_MS,
  reopenWhenBack,
  RELOADS,
  SLOW_CHECK_MS,
} from "./page-reopen.ts";

const HOUR_MS = 3_600_000;
const HTML = '<script>import("/_app/immutable/entry/start.js")</script>';
/** What the address of Rime answers. Undefined: there is no connection. */
let answer: (() => Response) | undefined;
const asked = vi.fn<() => void>();
const reload = vi.fn<() => void>();
const told = vi.fn<(answers: boolean) => void>();
let kept = false;
let stop: (() => void) | undefined;

function show(state: "visible" | "hidden"): void {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state);
  document.dispatchEvent(new Event("visibilitychange"));
}

/** The error page of a document. A load ends it, and the next document shows it again. */
function open(): void {
  stop?.();
  stop = reopenWhenBack(() => kept, reload, told);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", () => {
    asked();
    return answer === undefined
      ? Promise.reject(new TypeError("no network"))
      : Promise.resolve(answer());
  });
  answer = undefined;
  kept = false;
  reload.mockImplementation(open);
  localStorage.clear();
  show("visible");
});
afterEach(() => {
  stop?.();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("it loads Rime anew only when the connection is back, and not while Rime is behind", async () => {
  open();
  await vi.advanceTimersByTimeAsync(2 * CHECK_MS);
  expect(asked).toHaveBeenCalledTimes(3);
  expect(reload).not.toHaveBeenCalled();
  show("hidden");
  answer = () => new Response(HTML);
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(asked).toHaveBeenCalledTimes(3);
  show("visible");
  await vi.advanceTimersByTimeAsync(0);
  expect(reload).toHaveBeenCalledOnce();
});

test.each([
  { state: "errors", reply: () => new Response("bad gateway", { status: 502 }) },
  { state: "the page of another server", reply: () => new Response("<p>Log in</p>") },
])("hours of $state: never a load, and one question every 30 s", async ({ reply }) => {
  answer = reply;
  open();
  await vi.advanceTimersByTimeAsync((QUICK_CHECKS - 1) * CHECK_MS);
  expect(asked).toHaveBeenCalledTimes(QUICK_CHECKS);
  await vi.advanceTimersByTimeAsync(3 * HOUR_MS);
  expect(asked.mock.calls.length).toBeLessThanOrEqual(QUICK_CHECKS + (3 * HOUR_MS) / SLOW_CHECK_MS);
  expect(reload).not.toHaveBeenCalled();
});

test("a page that still fails after each load: three loads in an hour, a minute apart, over new starts too", async () => {
  answer = () => new Response(HTML);
  const times: number[] = [];
  reload.mockImplementation(() => {
    times.push(Date.now());
    open();
  });
  open();
  await vi.advanceTimersByTimeAsync(HOUR_MS / 2);
  // iOS starts Rime again.
  open();
  await vi.advanceTimersByTimeAsync(HOUR_MS / 2 - CHECK_MS);
  expect(times).toHaveLength(RELOADS);
  const gaps = times.slice(1).map((at, index) => at - Number(times[index]));
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(RELOAD_GAP_MS);
});

test("after the last load by itself it only tells whether the server answers", async () => {
  answer = () => new Response(HTML);
  open();
  await vi.advanceTimersByTimeAsync(3 * RELOAD_GAP_MS);
  expect(reload).toHaveBeenCalledTimes(RELOADS);
  expect(told).toHaveBeenLastCalledWith(true);
  answer = undefined;
  await vi.advanceTimersByTimeAsync(SLOW_CHECK_MS);
  expect(told).toHaveBeenLastCalledWith(false);
  expect(reload).toHaveBeenCalledTimes(RELOADS);
});

test("it never loads anew while something would be lost, and without a place for the mark", async () => {
  answer = () => new Response(HTML);
  kept = true;
  open();
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(reload).not.toHaveBeenCalled();
  kept = false;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("no storage");
  });
  await vi.advanceTimersByTimeAsync(HOUR_MS);
  expect(reload).not.toHaveBeenCalled();
});

test.each([
  "Failed to fetch dynamically imported module: https://rime.example/_app/immutable/nodes/9.js",
  "Importing a module script failed.",
  "'text/html' is not a valid JavaScript MIME type.",
  "error loading dynamically imported module: https://rime.example/_app/immutable/nodes/9.js",
  "Unable to preload CSS for /_app/immutable/assets/9.css",
])("files that did not arrive: %s", (message) => {
  expect(isLoadFailure(new TypeError(message))).toBe(true);
});

test("an error in Rime is not taken for a lost connection", () => {
  expect(isLoadFailure(new TypeError("undefined is not an object (evaluating 'a.b')"))).toBe(false);
  expect(isLoadFailure(new TypeError("Load failed"))).toBe(false);
});

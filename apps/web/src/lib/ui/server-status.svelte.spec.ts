import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { Runtime } from "./runtime.ts";
import { ServerStatus } from "./server-status.svelte.ts";

type Answer = () => Promise<Response>;

const ready: Answer = () => Promise.resolve(new Response(null, { status: 204 }));
/** Rime のサーバーが、保存できないと答えた。 */
const failing: Answer = () =>
  Promise.resolve(
    Response.json(
      { error: { code: "unavailable", message: "service unavailable" } },
      { status: 503 },
    ),
  );
/** 手前のプロキシが、サーバーにつながらないと答えた。 */
const proxy: Answer = () => Promise.resolve(new Response("Bad Gateway", { status: 502 }));
const cut: Answer = () => Promise.reject(new TypeError("Failed to fetch"));
/** この前からあるサーバーは、この入口を知らない。 */
const missing: Answer = () => Promise.resolve(Response.json({}, { status: 404 }));

let answer: Answer = ready;
let page: AbortController;
const recovered = vi.fn<() => void>();

const transport: typeof fetch = () => answer();

function start(): ServerStatus {
  const status = new ServerStatus();
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only what a readiness check needs
  status.start({ origin: "https://rime.example", transport } as Runtime, page.signal, recovered);
  return status;
}

const wait = (seconds: number) => vi.advanceTimersByTimeAsync(seconds * 1000);

beforeEach(() => {
  vi.useFakeTimers();
  page = new AbortController();
  answer = ready;
});
afterEach(() => {
  page.abort();
  vi.useRealTimers();
  vi.restoreAllMocks();
  recovered.mockReset();
});

test("a server that cannot store is said at once, and the notice ends by itself", async () => {
  const status = start();
  await wait(0);
  expect(status.trouble).toBeUndefined();
  answer = failing;
  await wait(30);
  expect(status.trouble).toBe("failing");
  expect(recovered).not.toHaveBeenCalled();
  answer = ready;
  await wait(5);
  expect(status.trouble).toBeUndefined();
  expect(recovered).toHaveBeenCalledTimes(1);
});

test.each([
  ["a cut connection", cut],
  ["a proxy in front of a stopped server", proxy],
])("%s is said only after two failures in a row", async (_name, failure) => {
  answer = failure;
  const status = start();
  await wait(0);
  expect(status.trouble).toBeUndefined();
  await wait(5);
  expect(status.trouble).toBe("unreachable");
});

test("one failed connection is not said", async () => {
  answer = cut;
  const status = start();
  await wait(0);
  answer = ready;
  await wait(5);
  answer = cut;
  await wait(30);
  expect(status.trouble).toBeUndefined();
});

test("the server is not blamed while this device is offline", async () => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  answer = cut;
  const status = start();
  await wait(5);
  expect(status.trouble).toBe("offline");
});

test.each([
  ["unreachable", true],
  ["offline", false],
] as const)("any answer of a server ends %s", async (trouble, onLine) => {
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(onLine);
  answer = cut;
  const status = start();
  await wait(5);
  expect(status.trouble).toBe(trouble);
  answer = missing;
  await wait(5);
  expect(status.trouble).toBeUndefined();
  expect(recovered).toHaveBeenCalledTimes(1);
});

test("an answer that says nothing about the storage does not end a failure to store", async () => {
  answer = failing;
  const status = start();
  await wait(0);
  answer = missing;
  await wait(5);
  expect(status.trouble).toBe("failing");
  expect(recovered).not.toHaveBeenCalled();
});

test("a slow server, and one that does not know the question, are not called broken", async () => {
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
  answer = cut;
  const status = start();
  await wait(60);
  expect(status.trouble).toBeUndefined();
  page.abort();
  page = new AbortController();
  answer = missing;
  const older = start();
  await wait(60);
  expect(older.trouble).toBeUndefined();
});

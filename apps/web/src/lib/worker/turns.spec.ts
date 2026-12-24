import { expect, test, vi } from "vite-plus/test";
import { Turns } from "./turns.ts";

const flush = () =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/** Requests that end when the test says so. `order`: which ones got their turn. */
function rig() {
  const turns = new Turns();
  const order: string[] = [];
  const ends = new Map<string, PromiseWithResolvers<void>>();
  return {
    turns,
    order,
    add(job: string, lane: string | undefined) {
      const end = Promise.withResolvers<void>();
      ends.set(job, end);
      return turns.run(job, lane, async () => {
        order.push(job);
        await end.promise;
      });
    },
    async endLatest() {
      ends.get(order.at(-1) ?? "")?.resolve();
      await flush();
    },
    async end(job: string) {
      ends.get(job)?.resolve();
      await flush();
    },
    /** End one after the other until nothing new starts. */
    async drain() {
      await flush();
      for (let at = 0; at < order.length; at += 1) {
        ends.get(order[at] ?? "")?.resolve();
        // oxlint-disable-next-line eslint/no-await-in-loop -- one turn after the other
        await flush();
      }
    },
  };
}

test("an app that asks once is next, however much another app has asked before", async () => {
  const r = rig();
  for (let index = 0; index < 10; index += 1) void r.add(`list-${index}`, "list");
  await flush();
  void r.add("note", "note");
  await r.drain();
  expect(r.order.slice(0, 3)).toEqual(["list-0", "note", "list-1"]);
  expect(r.order).toHaveLength(11);
});

test("lanes take turns, each with its oldest request", async () => {
  const r = rig();
  for (const job of ["a1", "a2", "a3", "b1", "b2", "c1"]) void r.add(job, job.slice(0, 1));
  await r.drain();
  expect(r.order).toEqual(["a1", "b1", "c1", "a2", "b2", "a3"]);
});

test("a new lane name with every request holds back no request that already waits", async () => {
  const r = rig();
  void r.add("first", "x");
  void r.add("app-1", "app");
  void r.add("app-2", "app");
  await flush();
  for (let index = 0; index < 20; index += 1) {
    void r.add(`new-${index}`, `lane-${index}`);
    // oxlint-disable-next-line eslint/no-await-in-loop -- one more arrives during every turn
    await r.endLatest();
  }
  expect(r.order.indexOf("app-1")).toBe(1);
  // Behind the lanes that had come before its own turn ended, and no others.
  expect(r.order.indexOf("app-2")).toBeLessThanOrEqual(4);
});

test("what the user started goes before every lane, also if it already waits in one", async () => {
  const r = rig();
  for (const job of ["a1", "a2", "a3", "b1"]) void r.add(job, job.slice(0, 1));
  void r.add("opened", undefined);
  r.turns.hurry("a3");
  r.turns.hurry("unknown");
  await r.drain();
  expect(r.order).toEqual(["a1", "opened", "a3", "b1", "a2"]);
});

test("a failed request passes the turn on, and a slow one does so after 5 s", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const r = rig();
    const failure = r.turns.run("failed", "a", () => Promise.reject(new Error("failed")));
    void r.add("slow", "a");
    void r.add("next", "a");
    await expect(failure).rejects.toThrow("failed");
    await flush();
    expect(r.order).toEqual(["slow"]);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(r.order).toEqual(["slow"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(r.order).toEqual(["slow", "next"]);
    // The slow one ends later. That gives nobody a second turn.
    void r.add("last", "b");
    await r.end("slow");
    expect(r.order).toEqual(["slow", "next"]);
    await r.end("next");
    expect(r.order).toEqual(["slow", "next", "last"]);
  } finally {
    vi.useRealTimers();
  }
});

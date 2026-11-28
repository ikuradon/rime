/* oxlint-disable vitest/no-conditional-in-test, eslint/max-lines-per-function -- 試験: 失敗した項目名の表示・条件つきの検査・ループの中の待ち */
import { describe, expect, test, vi } from "vite-plus/test";
import { Observer, stackOf } from "./observer.ts";
import { recordingSink } from "./test-support.ts";
import type { Sink } from "./sink.ts";

const NO_LIMIT = { windowMs: 60_000, perName: 1e6, perError: 1e6, errorTotal: 1e6, total: 1e6 };

describe("disabled (the default)", () => {
  test("a disabled sink receives and keeps nothing", async () => {
    const observer = new Observer({ context: "sw", load: () => Promise.resolve(null) });
    observer.emit("push.received", { kind: "job" });
    observer.error("push", new Error("x"));
    expect(await observer.ready).toBe(false);
    expect(observer.disabled).toBe(true);
    observer.emit("push.received", { kind: "job" });
    await observer.flush();
  });

  test("a failing load is disabled, not thrown", async () => {
    const observer = new Observer({
      context: "page",
      load: () => Promise.reject(new Error("boom")),
    });
    expect(await observer.ready).toBe(false);
    observer.emit("page.start", {});
  });
});

describe("enabled", () => {
  test("queues until the sink is ready and sends in order", async () => {
    const sink = recordingSink();
    const ready = Promise.withResolvers<Sink>();
    const observer = new Observer({ context: "sw", load: () => ready.promise, limits: NO_LIMIT });
    observer.emit("push.received", { kind: "job", cold: true });
    observer.emit("click.received", {});
    expect(sink.records).toHaveLength(0);
    ready.resolve(sink);
    expect(await observer.ready).toBe(true);
    expect(sink.records.map(({ name }) => name)).toEqual(["push.received", "click.received"]);
    expect(sink.records[0]?.tags).toEqual({ ctx: "sw", kind: "job", cold: "true" });
  });

  test("the pre-ready queue is bounded and the overflow is counted", async () => {
    const sink = recordingSink();
    const ready = Promise.withResolvers<Sink>();
    const observer = new Observer({ context: "sw", load: () => ready.promise, limits: NO_LIMIT });
    for (let i = 0; i < 40; i += 1) observer.emit("click.received", {});
    ready.resolve(sink);
    await observer.ready;
    expect(sink.records).toHaveLength(32);
    observer.emit("click.received", {});
    expect(sink.records.at(-1)?.numbers).toEqual({ dropped: 8 });
  });

  test("applies the allowlist: unknown fields, wrong types and values are dropped", async () => {
    const sink = recordingSink();
    const observer = new Observer({
      context: "sw",
      load: () => Promise.resolve(sink),
      limits: NO_LIMIT,
    });
    await observer.ready;
    observer.emit("job.timeline", {
      mode: "automatic",
      outcome: "https://x.example.invalid/?k=v",
      claim: "ok",
      cold: "true",
      attempt: "not-a-uuid",
      push_to_claim_ms: -5,
      claim_to_end_ms: Number.NaN,
      push_to_end_ms: 1234.6,
      approval_wait_ms: 1e12,
      lease_renews: 3,
      unknown_field: "secret",
      kind: "job",
    });
    expect(sink.records[0]).toMatchObject({
      name: "job.timeline",
      tags: { ctx: "sw", mode: "automatic", claim: "ok" },
      numbers: { push_to_end_ms: 1235, approval_wait_ms: 86_400_000, lease_renews: 3 },
    });
    expect(JSON.stringify(sink.records)).not.toMatch(/secret|example|not-a-uuid/u);
  });

  test("errors keep a listed type, code and place; the message is never read", async () => {
    const sink = recordingSink();
    const observer = new Observer({
      context: "sw",
      load: () => Promise.resolve(sink),
      limits: NO_LIMIT,
    });
    await observer.ready;
    const failure = Object.assign(new Error("nsec1canarymessage"), {
      name: "ApiFailure",
      code: "lease_lost",
    });
    observer.error("job", failure);
    observer.error(
      "secret place",
      Object.assign(new Error("x"), { name: "nsec1abc", code: "nsec1abc" }),
    );
    expect(sink.records[0]).toMatchObject({
      name: "sw.error",
      level: "error",
      tags: { where: "job", error_type: "ApiFailure", code: "lease_lost" },
      error: { where: "job" },
    });
    expect(sink.records[1]?.tags).toEqual({ ctx: "sw", where: "other", error_type: "other" });
    expect(JSON.stringify(sink.records.map(({ tags }) => tags))).not.toContain("canary");
  });

  test("applies the rate limits and reports the dropped count on the next event", async () => {
    const sink = recordingSink();
    const observer = new Observer({
      context: "sw",
      load: () => Promise.resolve(sink),
      now: () => 0,
    });
    await observer.ready;
    for (let i = 0; i < 20; i += 1) observer.emit("push.received", {});
    expect(sink.records).toHaveLength(12);
    for (let i = 0; i < 3; i += 1) observer.error("push", new TypeError("x"));
    expect(sink.records.filter(({ name }) => name === "sw.error")).toHaveLength(1);
  });

  test("a throwing sink never reaches the caller", async () => {
    const sink: Sink = {
      capture: () => {
        throw new Error("sink exploded");
      },
      flush: () => Promise.reject(new Error("flush exploded")),
    };
    const observer = new Observer({ context: "sw", load: () => Promise.resolve(sink) });
    await observer.ready;
    expect(() => {
      observer.emit("sw.boot", {});
      observer.error("push", new Error("x"));
    }).not.toThrow();
    await observer.flush();
  });

  test("flush gives up on a sink that never becomes ready", async () => {
    vi.useFakeTimers();
    const observer = new Observer({ context: "sw", load: () => new Promise<Sink>(() => {}) });
    const done = observer.flush();
    await vi.advanceTimersByTimeAsync(3500);
    await expect(done).resolves.toBeUndefined();
    vi.useRealTimers();
  });
});

describe("stackOf", () => {
  test("removes the message text so it cannot pose as stack frames", () => {
    const message = "boom\n    at nsec1canaryxxxxxxxxxxxxxxxx (https://x.example.invalid/a.js:1:1)";
    const error = new Error(message);
    error.stack = `Error: ${message}\n    at real (https://app.example.invalid/sw.js:5:6)`;
    const stack = stackOf(error) ?? "";
    expect(stack).not.toContain("nsec1canary");
    expect(stack).toContain("real");
    expect(stackOf("not an error")).toBeUndefined();
    expect(stackOf({ stack: 5 })).toBeUndefined();
  });
});

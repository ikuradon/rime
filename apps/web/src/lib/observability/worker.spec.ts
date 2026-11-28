/* oxlint-disable eslint/max-lines-per-function -- 試験: SW の段階ごとの時間の計測を一本ずつ確かめる */
import { describe, expect, test, vi } from "vite-plus/test";
import { freshFactory, tab } from "../storage/test-support.ts";
import { WorkerDiagnostics, type WorkerEvent } from "../worker/diagnostics.ts";
import { Observer } from "./observer.ts";
import { recordingSink } from "./test-support.ts";
import { WorkerTimeline } from "./timeline.ts";
import { createWorkerObserver } from "./worker.ts";

const NO_LIMIT = { windowMs: 60_000, perName: 1e6, perError: 1e6, errorTotal: 1e6, total: 1e6 };
const uuid = () => crypto.randomUUID();

async function timeline() {
  const sink = recordingSink();
  const observer = new Observer({
    context: "sw",
    load: () => Promise.resolve(sink),
    limits: NO_LIMIT,
  });
  await observer.ready;
  let clock = 1000;
  const line = new WorkerTimeline(observer, () => clock, 1000);
  const step = (ms: number) => {
    clock += ms;
  };
  const record = (event: WorkerEvent, attempt: string) => {
    line.diagnostic(event, attempt);
  };
  return { sink, line, step, record };
}

describe("job timeline", () => {
  test("an automatic job: push to claim, claim to the end, no approval", async () => {
    const { sink, line, step, record } = await timeline();
    const attempt = uuid();
    line.pushReceived({ type: "job", job_id: "bb".repeat(32), account_id: "aa".repeat(32) });
    record("push", attempt);
    step(300);
    record("claim", attempt);
    step(50);
    record("lease-renew", attempt);
    step(700);
    record("decided", attempt);
    expect(sink.records.map(({ name }) => name)).toEqual([
      "push.received",
      "job.claimed",
      "job.timeline",
    ]);
    expect(sink.records[0]).toMatchObject({
      tags: { kind: "job", cold: "true", attempt },
      numbers: { since_boot_ms: 0 },
    });
    expect(sink.records[2]).toMatchObject({
      tags: { mode: "automatic", outcome: "decided", claim: "ok", cold: "true", attempt },
      numbers: {
        push_to_claim_ms: 300,
        claim_to_end_ms: 750,
        push_to_end_ms: 1050,
        lease_renews: 1,
      },
    });
  });

  test("an approval job: wait time is from ask to decide; later pushes are not cold", async () => {
    const { sink, line, step, record } = await timeline();
    const first = uuid();
    line.pushReceived({ type: "job" });
    record("push", first);
    record("decided", first);
    sink.records.length = 0;
    const attempt = uuid();
    line.pushReceived({ type: "job" });
    record("push", attempt);
    step(200);
    record("claim", attempt);
    step(20);
    record("ask", attempt);
    record("pending", attempt);
    step(5000);
    record("decide", attempt);
    step(400);
    record("decided", attempt);
    const final = sink.records.at(-1);
    expect(final).toMatchObject({
      name: "job.timeline",
      tags: { mode: "approval", outcome: "decided", cold: "false" },
      numbers: { approval_wait_ms: 5000, claim_to_end_ms: 5420, push_to_end_ms: 5620 },
    });
    expect(sink.records.map(({ name }) => name)).toContain("job.approval_requested");
  });

  test("failures and non-terminal pushes are visible without invented values", async () => {
    const { sink, line, step, record } = await timeline();
    const attempt = uuid();
    line.pushReceived({ type: "job" });
    record("push", attempt);
    record("claim-failed", attempt);
    record("notification-failed", attempt);
    record("mailbox-failed", attempt);
    step(10);
    record("released", attempt);
    expect(sink.records.at(-1)).toMatchObject({
      tags: {
        mode: "unknown",
        outcome: "released",
        claim: "failed",
        notification_failed: "true",
        mailbox_failed: "true",
      },
    });
    expect(sink.records.at(-1)?.numbers).not.toHaveProperty("push_to_claim_ms");
    // sync など job 以外は push.received だけ（終わりの印がない）。
    sink.records.length = 0;
    line.pushReceived({ type: "sync", head: 3 });
    record("push", uuid());
    expect(sink.records.map(({ name, tags }) => [name, tags["kind"]])).toEqual([
      ["push.received", "sync"],
    ]);
    // 読めない本文は unknown。
    sink.records.length = 0;
    line.pushReceived("garbage");
    record("push", uuid());
    expect(sink.records[0]?.tags["kind"]).toBe("unknown");
  });

  test("events of an unknown attempt are ignored", async () => {
    const { sink, record } = await timeline();
    record("decided", uuid());
    record("claim", uuid());
    expect(sink.records).toEqual([]);
  });
});

describe("notificationclick", () => {
  test("is reported whether it arrives, with each route taken, and the outcome", async () => {
    const { sink, step, record } = await timeline();
    const attempt = uuid();
    record("click", attempt);
    record("click-focus", attempt);
    record("click-navigate", attempt);
    step(80);
    record("click-message", attempt);
    record("click-done", attempt);
    expect(sink.records.map(({ name }) => name)).toEqual(["click.received", "click.timeline"]);
    expect(sink.records[1]).toMatchObject({
      tags: {
        outcome: "ok",
        steps: "click>click-focus>click-navigate>click-message>click-done",
        cold: "true",
      },
      numbers: { duration_ms: 80 },
    });
  });

  test("an invalid or failed click is a failed outcome", async () => {
    const { sink, record } = await timeline();
    const attempt = uuid();
    record("click", attempt);
    record("click-invalid", attempt);
    expect(sink.records.at(-1)).toMatchObject({
      name: "click.timeline",
      tags: { outcome: "failed", steps: "click>click-invalid" },
    });
  });
});

describe("the worker observer", () => {
  test("the default build is a pass-through that records locally and sends nothing", async () => {
    const worker = createWorkerObserver();
    const factory = freshFactory();
    const db = tab(factory);
    const diagnostics = worker.diagnostics(db);
    expect(diagnostics.constructor).toBe(WorkerDiagnostics);
    expect(() => {
      worker.pushReceived({ type: "job" });
      worker.report("push", new Error("x"));
    }).not.toThrow();
    expect(await worker.timeShared("job", () => Promise.resolve(7))).toBe(7);
    await expect(worker.timeShared("job", () => Promise.reject(new Error("kept")))).rejects.toThrow(
      "kept",
    );
    db.close();
  });

  test("shared pushes are timed and the result is untouched", async () => {
    vi.stubGlobal("RIME_OBS_BUILD", true);
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("{}", { status: 404 })));
    const worker = createWorkerObserver(() => 0);
    expect(await worker.timeShared("job", () => Promise.resolve("done"))).toBe("done");
    await expect(worker.timeShared("job", () => Promise.reject(new Error("kept")))).rejects.toThrow(
      "kept",
    );
    vi.unstubAllGlobals();
  });
});

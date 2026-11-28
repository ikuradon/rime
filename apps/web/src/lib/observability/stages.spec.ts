/* oxlint-disable eslint/max-lines -- 試験: 段階の列を一つずつ確かめる */
/* oxlint-disable unicorn/consistent-function-scoping -- 試験の補助 */
/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion, typescript/no-unsafe-assignment, vitest/no-conditional-in-test -- 試験: 段階の列から実際の所要時間と状態を、実 SDK とモックの送信口で確かめる */
import type { Event } from "@sentry/browser";
import { describe, expect, test, vi } from "vite-plus/test";
import { freshFactory, tab } from "../storage/test-support.ts";
import { createSentrySink } from "./sentry-sink.ts";
import { DSN, KNOWN_FILES, capturingTransport, sentEnvelopes } from "./test-support.ts";
import { WorkerTimeline } from "./timeline.ts";
import { ActiveWorkerObserver } from "./worker.ts";

const JOB = "bb".repeat(32);
const ACCOUNT = "aa".repeat(32);

function setup() {
  const sent: string[] = [];
  const clock = { now: 1000 };
  const sink = createSentrySink({
    dsn: DSN,
    environment: "verification",
    files: KNOWN_FILES,
    transport: capturingTransport(sent),
  });
  const worker = new ActiveWorkerObserver(
    () => clock.now,
    () => Promise.resolve(sink),
  );
  const step = (ms: number) => {
    clock.now += ms;
  };
  const stage = worker.stage;
  if (stage === undefined) throw new Error("stage notifier is missing");
  const events = async (): Promise<Event[]> => {
    await worker.after(Promise.resolve());
    return sentEnvelopes(sent).flatMap((value) => {
      const [, items] = value as [unknown, [unknown, Event][]];
      return items.map(([, payload]) => payload);
    });
  };
  const named = async (name: string) => (await events()).filter(({ message }) => message === name);
  const numbers = (event: Event | undefined) =>
    (event?.contexts?.["rime"] ?? {}) as Record<string, number>;
  return { sent, step, stage, worker, named, events, numbers };
}

const push = (kind = "job") => ({ type: kind, job_id: JOB, account_id: ACCOUNT, deadline: 9 });

describe("shared path", () => {
  test("an automatic job reports each phase's real duration", async () => {
    const { worker, step, stage, named, numbers } = setup();
    worker.pushReceived(push());
    await worker.timeShared("job", async () => {
      step(300);
      stage("claimed", JOB);
      step(40);
      stage("signing", JOB);
      step(60);
      stage("signed", JOB);
      step(250);
      stage("completed", JOB);
      await Promise.resolve();
    });
    const [timeline] = await named("job.timeline");
    expect(timeline?.tags).toMatchObject({
      path: "shared",
      trigger: "push",
      outcome: "decided",
      mode: "automatic",
      claim: "ok",
      failed: "false",
      cold: "true",
    });
    expect(numbers(timeline)).toMatchObject({
      push_to_claim_ms: 300,
      claim_to_end_ms: 350,
      push_to_end_ms: 650,
      sign_ms: 60,
      complete_ms: 250,
    });
    expect(numbers(timeline)).not.toHaveProperty("approval_wait_ms");
    const progress = await named("job.progress");
    expect(progress.map(({ tags }) => tags?.["stage"])).toEqual(["signing", "signed"]);
    expect(numbers(progress[1])).toMatchObject({ push_to_stage_ms: 400 });
    expect(await named("job.claimed")).toHaveLength(1);
    expect(await named("shared.push")).toHaveLength(1);
  });

  test("an approval job: deferred ends the first run, the resume measures the wait", async () => {
    const { worker, step, stage, named, numbers } = setup();
    worker.pushReceived(push());
    await worker.timeShared("job", async () => {
      step(200);
      stage("claimed", JOB);
      step(30);
      stage("deferred", JOB);
      await Promise.resolve();
    });
    step(5000);
    // 承認後の再開（push なしの巡回・再開の経路）。
    stage("resumed", JOB);
    step(20);
    stage("signing", JOB);
    step(10);
    stage("signed", JOB);
    step(80);
    stage("completed", JOB);
    const timelines = await named("job.timeline");
    expect(timelines).toHaveLength(2);
    expect(timelines[0]?.tags).toMatchObject({
      outcome: "deferred",
      mode: "approval",
      trigger: "push",
    });
    expect(numbers(timelines[0])).toMatchObject({ push_to_claim_ms: 200, claim_to_end_ms: 30 });
    expect(timelines[1]?.tags).toMatchObject({
      outcome: "decided",
      mode: "approval",
      trigger: "resume",
      claim: "ok",
    });
    expect(numbers(timelines[1])).toMatchObject({
      approval_wait_ms: 5000,
      sign_ms: 10,
      complete_ms: 80,
    });
  });

  test("a failure and a release are reported with their state", async () => {
    const { worker, step, stage, named } = setup();
    worker.pushReceived(push());
    await expect(
      worker.timeShared("job", () => {
        stage("claimed", JOB);
        step(10);
        stage("signing", JOB);
        stage("failed", JOB);
        return Promise.reject(new Error("boom"));
      }),
    ).rejects.toThrow("boom");
    const [failed] = await named("job.timeline");
    expect(failed?.tags).toMatchObject({ outcome: "failed", failed: "true" });
    const other = "cc".repeat(32);
    stage("claimed", other);
    stage("released", other);
    const timelines = await named("job.timeline");
    expect(timelines[1]?.tags).toMatchObject({ outcome: "released", failed: "false" });
  });

  test("the approval notice shown after a deferral is its own event, not a new run", async () => {
    const { worker, stage, named } = setup();
    worker.pushReceived(push());
    await worker.timeShared("job", () => {
      stage("claimed", JOB);
      stage("deferred", JOB);
      return Promise.resolve();
    });
    // 共有ワーカーが承認の通知を出した（処理はすでに閉じている）。
    stage("approval_requested", JOB);
    expect(await named("job.timeline")).toHaveLength(1);
    const asked = await named("job.approval_requested");
    expect(asked).toHaveLength(1);
    expect(asked[0]?.tags).toMatchObject({ cold: "false" });
    // 閉じていない処理（開きっぱなしの run）を作らない: 次の再開は新しい run として閉じる。
    stage("resumed", JOB);
    stage("completed", JOB);
    expect(await named("job.timeline")).toHaveLength(2);
  });

  test("a push that never reaches the signer is closed as released when the push returns", async () => {
    const { worker, named } = setup();
    worker.pushReceived(push());
    await worker.timeShared("job", () => Promise.resolve());
    const [timeline] = await named("job.timeline");
    expect(timeline?.tags).toMatchObject({ outcome: "released", claim: "none", path: "shared" });
  });

  test("no ID or content is ever sent", async () => {
    const { worker, stage, sent, named } = setup();
    worker.pushReceived(push());
    await worker.timeShared("job", () => {
      stage("claimed", JOB);
      stage("completed", JOB);
      return Promise.resolve();
    });
    await named("job.timeline");
    expect(sent.join()).not.toContain(JOB);
    expect(sent.join()).not.toContain(ACCOUNT);
  });
});

describe("legacy path", () => {
  test("stages refine the handler's timeline without a second one", async () => {
    const { worker, step, stage, named, numbers } = setup();
    const db = tab(freshFactory());
    const diagnostics = worker.diagnostics(db);
    const attempt = crypto.randomUUID();
    worker.pushReceived(push());
    diagnostics.record("push", attempt);
    step(250);
    diagnostics.record("claim", attempt);
    stage("claimed", JOB);
    step(15);
    stage("approval_requested", JOB);
    diagnostics.record("ask", attempt);
    step(4000);
    diagnostics.record("decide", attempt);
    stage("resumed", JOB);
    step(5);
    stage("signing", JOB);
    step(35);
    stage("signed", JOB);
    step(120);
    stage("completed", JOB);
    diagnostics.record("decided", attempt);
    await diagnostics.flush();
    const timelines = await named("job.timeline");
    expect(timelines).toHaveLength(1);
    expect(timelines[0]?.tags).toMatchObject({
      path: "legacy",
      trigger: "push",
      mode: "approval",
      outcome: "decided",
      attempt,
    });
    expect(numbers(timelines[0])).toMatchObject({
      push_to_claim_ms: 250,
      approval_wait_ms: 4000,
      sign_ms: 35,
      complete_ms: 120,
    });
    expect(await named("job.claimed")).toHaveLength(1);
    expect(await named("job.approval_requested")).toHaveLength(1);
    db.close();
  });

  test("a stage failure is shown on the handler's timeline", async () => {
    const { worker, stage, named } = setup();
    const db = tab(freshFactory());
    const diagnostics = worker.diagnostics(db);
    const attempt = crypto.randomUUID();
    worker.pushReceived(push());
    diagnostics.record("push", attempt);
    // 実際の順: 通信の claim の印（試行の ID つき）のあとに、署名器の通知が来る。
    diagnostics.record("claim", attempt);
    stage("claimed", JOB);
    stage("failed", JOB);
    diagnostics.record("released", attempt);
    const [timeline] = await named("job.timeline");
    expect(timeline?.tags).toMatchObject({ outcome: "released", failed: "true", path: "legacy" });
    db.close();
  });
});

describe("a redelivered push never takes over the attempt that holds the job", () => {
  test("legacy: the first attempt keeps its sign/complete timing; the later push is a recorded duplicate", async () => {
    const { worker, step, stage, named, numbers } = setup();
    const db = tab(freshFactory());
    const diagnostics = worker.diagnostics(db);
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    worker.pushReceived(push());
    diagnostics.record("push", first);
    step(100);
    diagnostics.record("claim", first);
    stage("claimed", JOB);
    // 先の試行が claim の後で止まっている間に、同じジョブが再配送される。
    step(2000);
    worker.pushReceived(push());
    diagnostics.record("push", second);
    expect((await named("job.timeline")).map(({ tags }) => tags?.["outcome"])).toEqual([
      "duplicate",
    ]);
    expect((await named("job.timeline"))[0]?.tags).toMatchObject({
      attempt: second,
      claim: "none",
    });
    // 先の試行が再開して、署名・complete まで進む。
    step(10);
    stage("signing", JOB);
    step(40);
    stage("signed", JOB);
    step(300);
    stage("completed", JOB);
    diagnostics.record("decided", first);
    const timelines = await named("job.timeline");
    expect(timelines).toHaveLength(2);
    expect(timelines[1]?.tags).toMatchObject({
      attempt: first,
      outcome: "decided",
      path: "legacy",
      claim: "ok",
    });
    expect(numbers(timelines[1])).toMatchObject({
      sign_ms: 40,
      complete_ms: 300,
      push_to_claim_ms: 100,
    });
    db.close();
  });

  test("legacy: a later push after the first finished is a fresh attempt, not a duplicate", async () => {
    const { worker, stage, named } = setup();
    const db = tab(freshFactory());
    const diagnostics = worker.diagnostics(db);
    const first = crypto.randomUUID();
    worker.pushReceived(push());
    diagnostics.record("push", first);
    diagnostics.record("claim", first);
    stage("claimed", JOB);
    diagnostics.record("decided", first);
    const second = crypto.randomUUID();
    worker.pushReceived(push());
    diagnostics.record("push", second);
    diagnostics.record("claim", second);
    stage("claimed", JOB);
    stage("completed", JOB);
    diagnostics.record("decided", second);
    expect((await named("job.timeline")).map(({ tags }) => tags?.["outcome"])).toEqual([
      "decided",
      "decided",
    ]);
    db.close();
  });

  test("shared: the push that took the job keeps its stages; the later push is a duplicate", async () => {
    const { worker, step, stage, named, numbers } = setup();
    const hold = Promise.withResolvers<void>();
    worker.pushReceived(push());
    const holder = worker.timeShared("job", async () => {
      step(50);
      stage("claimed", JOB);
      await hold.promise;
      stage("signing", JOB);
      step(30);
      stage("signed", JOB);
      step(200);
      stage("completed", JOB);
    });
    // 先の試行が claim の後で止まっている間に再配送。後発はロックを取れず、何もせず戻る。
    step(1500);
    worker.pushReceived(push());
    await worker.timeShared("job", () => Promise.resolve());
    expect((await named("job.timeline")).map(({ tags }) => tags?.["outcome"])).toEqual([
      "duplicate",
    ]);
    hold.resolve();
    await holder;
    const timelines = await named("job.timeline");
    expect(timelines).toHaveLength(2);
    expect(timelines[1]?.tags).toMatchObject({
      outcome: "decided",
      path: "shared",
      trigger: "push",
      claim: "ok",
    });
    expect(numbers(timelines[1])).toMatchObject({
      sign_ms: 30,
      complete_ms: 200,
      push_to_claim_ms: 50,
    });
  });

  test("shared: pushes that arrive before any claim attach the signer's stages to the oldest, once", async () => {
    const { worker, step, stage, named, numbers } = setup();
    worker.pushReceived(push());
    const first = worker.timeShared("job", async () => {
      await Promise.resolve();
      step(20);
      stage("claimed", JOB);
      step(25);
      stage("signing", JOB);
      stage("signed", JOB);
      step(5);
      stage("completed", JOB);
    });
    worker.pushReceived(push());
    const second = worker.timeShared("job", () => Promise.resolve());
    await Promise.all([first, second]);
    const timelines = await named("job.timeline");
    expect(
      timelines.map(({ tags }) => String(tags?.["outcome"])).toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(["decided", "released"]);
    const decided = timelines.find(({ tags }) => tags?.["outcome"] === "decided");
    expect(numbers(decided)).toMatchObject({ sign_ms: 0, complete_ms: 5 });
  });
});

describe("hostile push bodies and failing observers never escape", () => {
  const hostile = [
    { type: "job", job_id: Object.create(null), account_id: ACCOUNT, deadline: 9 },
    {
      type: "job",
      job_id: {
        toString: () => {
          throw new Error("nope");
        },
      },
    },
    { type: "job", job_id: ["x"], account_id: 1 },
    {
      type: {
        toString: () => {
          throw new Error("nope");
        },
      },
      job_id: JOB,
    },
    { type: "job", job_id: "not-hex" },
    null,
    "text",
    42,
  ];

  test.each(hostile.map((value, index) => [index, value] as const))(
    "body %i is ignored without throwing",
    async (_index, value) => {
      const { worker, named } = setup();
      expect(() => {
        worker.pushReceived(value);
      }).not.toThrow();
      await expect(worker.timeShared("job", () => Promise.resolve("ok"))).resolves.toBe("ok");
      expect(await named("job.timeline")).toHaveLength(0);
    },
  );

  test("every observer entry point swallows its own failures", async () => {
    const { worker } = setup();
    const boom = () => {
      throw new Error("observer exploded");
    };
    const spies = [
      vi.spyOn(WorkerTimeline.prototype, "pushReceived").mockImplementation(boom),
      vi.spyOn(WorkerTimeline.prototype, "sharedReceived").mockImplementation(boom),
      vi.spyOn(WorkerTimeline.prototype, "sharedEnded").mockImplementation(boom),
      vi.spyOn(WorkerTimeline.prototype, "stage").mockImplementation(boom),
      vi.spyOn(WorkerTimeline.prototype, "diagnostic").mockImplementation(boom),
    ];
    const db = tab(freshFactory());
    const diagnostics = worker.diagnostics(db);
    expect(() => {
      worker.pushReceived(push());
      diagnostics.record("push", crypto.randomUUID());
      worker.stage?.("claimed", JOB);
      worker.report("job", new Error("x"));
    }).not.toThrow();
    await expect(worker.timeShared("job", () => Promise.resolve(7))).resolves.toBe(7);
    await expect(worker.timeShared("job", () => Promise.reject(new Error("kept")))).rejects.toThrow(
      "kept",
    );
    for (const spy of spies) spy.mockRestore();
    db.close();
  });
});

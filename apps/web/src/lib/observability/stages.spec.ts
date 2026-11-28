/* oxlint-disable unicorn/consistent-function-scoping -- 試験の補助 */
/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion, typescript/no-unsafe-assignment, vitest/no-conditional-in-test -- 試験: 段階の列から実際の所要時間と状態を、実 SDK とモックの送信口で確かめる */
import type { Event } from "@sentry/browser";
import { describe, expect, test } from "vite-plus/test";
import { freshFactory, tab } from "../storage/test-support.ts";
import { createSentrySink } from "./sentry-sink.ts";
import { DSN, KNOWN_FILES, capturingTransport, sentEnvelopes } from "./test-support.ts";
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
    stage("claimed", JOB);
    stage("failed", JOB);
    diagnostics.record("released", attempt);
    const [timeline] = await named("job.timeline");
    expect(timeline?.tags).toMatchObject({ outcome: "released", failed: "true", path: "legacy" });
    db.close();
  });
});

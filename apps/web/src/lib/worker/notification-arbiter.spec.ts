import { expect, test } from "vite-plus/test";
import {
  NotificationArbiter,
  type Candidate,
  type Effect,
  type Event,
  type Request,
  type Slot,
} from "./notification-arbiter";

type Reply = { result: "shown" | "rejected"; delay: number } | "pending";
const shown = (delay = 0): Reply => ({ result: "shown", delay });
const reject = (delay = 0): Reply => ({ result: "rejected", delay });

interface Individual extends Candidate {
  delay: number;
  abandon?: "unknown" | "unsafe" | "blocked";
}

interface Input {
  at: number;
  push?: number;
  event: Event;
}

interface Visible {
  slot: Slot | "legacy";
  id: string;
  push?: string;
  job: string;
}

interface Overlap {
  ids: string[];
  pushes: string[];
  start: number;
  end?: number;
  legacy: boolean;
}

interface Script {
  inputs: readonly Input[];
  outcomes: Readonly<Record<Slot, readonly Reply[]>>;
  candidates?: readonly Individual[];
  closeDelay?: number;
  reservation?: "stored" | "rejected" | "timeout";
  seed?: readonly Visible[];
  starts?: readonly number[];
  wakes?: readonly { at: number; action: "approval" | "close"; job?: string }[];
  horizon?: number;
}

const approval = (delay: number, id = "approval"): Individual => ({
  id,
  kind: "approval",
  preparation: 350,
  delay,
});
const oldT: Visible = { slot: "T", id: "old-approval", job: "job" };
const legacy: Visible = { slot: "legacy", id: "old-temporary", job: "job" };
const input = (at: number, event: Event, push?: number): Input => ({ at, event, push });
const candidate = (at: number, item: Individual): Input =>
  input(at, { type: "candidate", candidate: item });
const common = (at: number): Input => input(at, { type: "common", reason: "unknown" });
const fallback = (at: number, preparing: boolean): Input =>
  input(at, { type: "fallback", preparing });

interface Task {
  at: number;
  run: () => void;
  timer?: number;
}

// A callback is queued only after its cause. Sorting by virtual time and
// replaying choices at ties covers both callback and timer microtask orders.
function simulate(script: Script, choices: readonly number[] = []) {
  let now = 0;
  let max = 0;
  let maxWithoutException = 0;
  let exception = false;
  const work: Task[] = [];
  const initial = (script.seed ?? []).filter((v) => v.job === "job").length;
  const visible = [...(script.seed ?? [])];
  const overlaps: Overlap[] = [];
  const waits: { push: string; at: number; count: number; status: string }[] = [];
  const trace: { push: number; at: number; effect: Effect }[] = [];
  const arbiters = (script.starts ?? [0]).map(
    (at, i) => new NotificationArbiter(String(i), at, at + 12000),
  );
  const ties: number[] = [];
  const maxOwn = arbiters.map(() => 0);

  function observe() {
    const ownJob = visible.filter((v) => v.job === "job");
    max = Math.max(max, ownJob.length);
    if (!exception) maxWithoutException = Math.max(maxWithoutException, ownJob.length);
    for (const [i, arbiter] of arbiters.entries()) {
      maxOwn[i] = Math.max(maxOwn[i] ?? 0, visible.filter((v) => v.push === arbiter.push).length);
    }
    const ids = ownJob.map((v) => v.id).sort();
    const previous = overlaps.at(-1);
    if (previous && previous.end === undefined) {
      if (ids.join() === previous.ids.join()) return;
      previous.end = now;
    }
    if (ids.length >= 2) {
      overlaps.push({
        ids,
        start: now,
        legacy: ownJob.some((v) => v.slot === "legacy"),
        pushes: ownJob.flatMap((v) => (v.push === undefined ? [] : [v.push])),
      });
    }
  }

  function show(instance: Visible) {
    const old = visible.findIndex(
      (v) => v.slot === instance.slot && (instance.slot === "U" || v.job === instance.job),
    );
    if (old !== -1) visible.splice(old, 1);
    visible.push(instance);
    observe();
  }

  function close(id: string) {
    const index = visible.findIndex((v) => v.id === id);
    if (index !== -1) visible.splice(index, 1);
    observe();
  }

  function schedule(at: number, run: () => void, timer?: number) {
    work.push({ at, run, timer });
  }

  function send(push: number, event: Event) {
    const arbiter = arbiters[push];
    if (!arbiter) throw new Error("unknown push");
    for (const effect of arbiter.dispatch(now, event)) {
      trace.push({ push, at: now, effect });
      switch (effect.type) {
        case "show": {
          const request = effect.request;
          const attempt = arbiter.requests.filter((r) => r.slot === request.slot).length;
          const reply = script.outcomes[request.slot][attempt - 1] ?? "pending";
          if (reply === "pending") break;
          schedule(now + reply.delay, () => {
            if (reply.result === "shown")
              show({ slot: request.slot, id: request.id, push: request.push, job: "job" });
            send(push, { type: "result", id: request.id, result: reply.result });
          });
          break;
        }
        case "prepare": {
          const item = script.candidates?.find((c) => c.id === effect.candidate.id);
          if (item) {
            schedule(now + item.delay, () =>
              send(
                push,
                item.abandon
                  ? { type: "abandon", generation: effect.generation, reason: item.abandon }
                  : { type: "prepared", generation: effect.generation },
              ),
            );
          }
          break;
        }
        case "reserve": {
          const result = script.reservation ?? "stored";
          schedule(result === "timeout" ? effect.by : now, () => {
            send(push, { type: "reservation", id: effect.request.id, result });
          });
          break;
        }
        case "wait-over":
          waits.push({
            push: arbiter.push,
            at: now,
            status: effect.status,
            count: visible.filter((v) => v.push === arbiter.push).length,
          });
          break;
        case "recheck": {
          const old = work.findIndex((task) => task.timer === push);
          if (old !== -1) work.splice(old, 1);
          if (effect.at !== undefined)
            schedule(effect.at, () => send(push, { type: "timer" }), push);
          break;
        }
        case "close-legacy": {
          const delay = script.closeDelay;
          const target = visible.find((v) => v.slot === "legacy" && v.job === "job");
          if (delay !== undefined && now + delay < effect.by) {
            schedule(now + delay, () => {
              if (target) close(target.id);
              const count = visible.filter((v) => v.job === "job").length;
              send(push, { type: "migration-close", cleared: count < 2 });
            });
          }
          break;
        }
        case "legacy-exception":
          exception = true;
          break;
      }
    }
  }

  observe();
  for (const [push, arbiter] of arbiters.entries()) {
    schedule(arbiter.startedAt, () => {
      const wouldAddThird =
        visible.filter((v) => v.job === "job").length >= 2 &&
        visible.some((v) => v.slot === "legacy" && v.job === "job");
      send(push, { type: "migration", wouldAddThird });
    });
  }
  for (const { at, push = 0, event } of script.inputs) schedule(at, () => send(push, event));
  for (const wake of script.wakes ?? []) {
    schedule(wake.at, () => {
      const job = wake.job ?? "job";
      const u = visible.find((v) => v.slot === "U" && v.job === job);
      if (wake.action === "close") {
        if (u) close(u.id);
      } else {
        show({ slot: "T", job, id: `wake:${wake.at}`, push: u?.push });
      }
    });
  }

  for (;;) {
    const at = Math.min(...work.map((task) => task.at));
    if (at > (script.horizon ?? 3000)) break;
    now = at;
    const indices = work.flatMap((task, index) => (task.at === now ? [index] : []));
    const choice = indices.length > 1 ? (choices[ties.push(indices.length) - 1] ?? 0) : 0;
    const [task] = work.splice(indices[choice] ?? -1, 1);
    if (!task) throw new Error("missing scheduled event");
    task.run();
  }
  return {
    max,
    maxWithoutException,
    initial,
    exception,
    overlaps,
    waits,
    trace,
    ties,
    maxOwn,
    visible,
    requests: arbiters.flatMap((arbiter) => arbiter.requests),
  };
}

function describeRequests(requests: readonly Request[]) {
  return requests.map(({ id, at, result }) => [id, at, result]);
}

const lateApproval = approval(40);
const lateRetry: Script = {
  inputs: [fallback(1500, true), candidate(2289, lateApproval)],
  candidates: [lateApproval],
  outcomes: { U: [reject(440), shown()], T: ["pending"] },
};

const migration: Script = {
  inputs: [fallback(1500, true)],
  outcomes: { U: [shown()], T: [] },
  closeDelay: 100,
  seed: [oldT, legacy],
};

test("t213-4 migration: bounded close must precede a show that would make three", () => {
  const run = simulate(migration);
  expect(run.maxWithoutException).toBe(2);
  expect(run.waits).toEqual([{ push: "0", at: 1950, count: 1, status: "shown" }]);
});

test("t213-4 late T: lend at 2290, issue at 2330, and still try U #2 before D", () => {
  const run = simulate(lateRetry);
  expect(run.trace).toContainEqual({
    push: 0,
    at: 2290,
    effect: expect.objectContaining({ type: "prepare" }),
  });
  expect(describeRequests(run.requests).slice(0, 2)).toEqual([
    ["0:T:1", 2330, "pending"],
    ["0:U:1", 1850, "rejected"],
  ]);
  expect(run.waits[0]).toMatchObject({ count: 1, status: "shown" });
  expect(run.requests.find((r) => r.id === "0:U:2")?.at).toBeLessThan(2500);
});

/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function -- share the virtual OS, fixtures and grid */
import { expect, test } from "vite-plus/test";
import {
  NotificationArbiter,
  observeNoticeOverlap,
  type Candidate,
  type Effect,
  type Event,
  type NoticeInstance,
  type NoticeOverlap,
  type Request,
  type Slot,
} from "./notification-arbiter";

type Reply = { result: "shown" | "rejected"; delay: number } | "pending";
const shown = (delay = 0): Reply => ({ result: "shown", delay });
const reject = (delay = 0): Reply => ({ result: "rejected", delay });

interface Individual extends Candidate {
  delay: number;
  preparationDelays?: readonly number[];
  abandon?: "unknown" | "unsafe" | "blocked";
}

interface Input {
  at: number;
  push?: number | undefined;
  event: Event;
}

interface Visible {
  slot: Slot | "legacy";
  id: string;
  push?: string | undefined;
  job: string;
}

interface Script {
  inputs: readonly Input[];
  outcomes: Readonly<Record<Slot, readonly Reply[]>>;
  candidates?: readonly Individual[];
  closeDelay?: number | undefined;
  reservation?: "stored" | "rejected" | "timeout";
  seed?: readonly Visible[];
  starts?: readonly number[];
  generations?: readonly number[];
  secondOutcomes?: Script["outcomes"];
  wakes?: readonly { at: number; action: "approval" | "close"; job?: string }[];
  staleClose?: { at: number; slot: Slot; generation: number };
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
  timer?: number | undefined;
  passive?: boolean | undefined;
}

// A callback is queued only after its cause. Sorting by virtual time and
// replaying choices at ties covers both callback and timer microtask orders.
function simulate(script: Script, choices: readonly number[] = []) {
  let now = 0;
  let max = 0;
  let maxWithoutException = 0;
  let exception = false;
  let invalidIncrease = false;
  const closeStarted = new Map<number, number>();
  const closeConfirmed = new Set<number>();
  const closeConfirmedAtWait = new Set<string>();
  const permittedLegacyShows = new Set<string>();
  const work: Task[] = [];
  const initial = (script.seed ?? []).filter((v) => v.job === "job").length;
  let previousCount = initial;
  const visible = [...(script.seed ?? [])];
  const overlaps: NoticeOverlap[] = [];
  let active: NoticeOverlap | undefined;
  const observed: { at: number; instances: readonly NoticeInstance[] }[] = [];
  const waits: {
    push: string;
    at: number;
    count: number;
    status: string;
    reason?: "legacy-excess";
  }[] = [];
  const trace: { push: number; at: number; effect: Effect }[] = [];
  const arbiters = (script.starts ?? [0]).map(
    (at, i) => new NotificationArbiter(String(i), at, at + 12000),
  );
  const ties: number[] = [];
  const maxOwn = arbiters.map(() => 0);
  const preparations = new Map<string, number>();
  const shortenedLeases = new Map<string, number>();

  function observe(authorizedBy?: string) {
    const ownJob = visible.filter((v) => v.job === "job");
    const hasLegacy = ownJob.some(({ slot }) => slot === "legacy");
    const allowed =
      authorizedBy !== undefined && permittedLegacyShows.has(authorizedBy) && hasLegacy;
    // An existing excess may remain or shrink. Only the authorized U may
    // raise the count back to three after recovery.
    if (ownJob.length > Math.max(previousCount, allowed ? 3 : 2)) {
      invalidIncrease = true;
    }
    previousCount = ownJob.length;
    max = Math.max(max, ownJob.length);
    if (!allowed) maxWithoutException = Math.max(maxWithoutException, ownJob.length);
    for (const [i, arbiter] of arbiters.entries()) {
      maxOwn[i] = Math.max(maxOwn[i] ?? 0, visible.filter((v) => v.push === arbiter.push).length);
    }
    observed.push({ at: now, instances: ownJob });
    const transition = observeNoticeOverlap(active, now, ownJob);
    active = transition.active;
    overlaps.push(...transition.records);
  }

  function show(instance: Visible) {
    const old = visible.findIndex(
      (v) => v.slot === instance.slot && (instance.slot === "U" || v.job === instance.job),
    );
    if (old !== -1) visible.splice(old, 1);
    visible.push(instance);
    observe(instance.id);
  }

  function close(id: string) {
    const index = visible.findIndex((v) => v.id === id);
    if (index !== -1) visible.splice(index, 1);
    observe();
  }

  function schedule(at: number, run: () => void, timer?: number, passive?: boolean) {
    work.push({ at, run, timer, passive });
  }

  function send(push: number, event: Event) {
    const arbiter = arbiters[push];
    if (!arbiter) throw new Error("unknown push");
    const effects = arbiter.dispatch(now, event);
    for (const effect of effects) {
      trace.push({ push, at: now, effect });
      switch (effect.type) {
        case "show": {
          const request = effect.request;
          const closeAt = closeStarted.get(push);
          const sameJob = visible.filter((v) => v.job === "job");
          if (
            request.slot === "U" &&
            closeAt !== undefined &&
            now >= Math.min(closeAt + 500, arbiter.startedAt + 1950) &&
            sameJob.length === 2 &&
            sameJob.some((v) => v.slot === "legacy") &&
            sameJob.every((v) => v.slot !== "U") &&
            effects.some((item) => item.type === "legacy-exception")
          ) {
            permittedLegacyShows.add(request.id);
          }
          const attempt = arbiter.requests.filter((r) => r.slot === request.slot).length;
          const outcomes =
            push === 1 ? (script.secondOutcomes ?? script.outcomes) : script.outcomes;
          const reply = outcomes[request.slot][attempt - 1] ?? "pending";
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
            const key = `${push}:${item.id}`;
            const number = preparations.get(key) ?? 0;
            preparations.set(key, number + 1);
            const preparedAt = now + (item.preparationDelays?.[number] ?? item.delay);
            schedule(preparedAt, () => {
              if (preparedAt >= (shortenedLeases.get(`${push}:${effect.generation}`) ?? Infinity))
                return;
              const generation = script.generations?.[push] ?? 0;
              const pending = arbiters.some(
                (peer, index) =>
                  index !== push &&
                  (script.generations?.[index] ?? 0) === generation &&
                  peer.requests.some(
                    (r) =>
                      r.slot === "T" && r.result === "pending" && r.candidate?.kind !== item.kind,
                  ),
              );
              send(
                push,
                item.abandon || pending
                  ? {
                      type: "abandon",
                      generation: effect.generation,
                      reason: item.abandon ?? "blocked",
                    }
                  : { type: "prepared", generation: effect.generation },
              );
            });
          }
          break;
        }
        case "reserve": {
          const result = script.reservation ?? "stored";
          schedule(
            result === "timeout" ? effect.by : now,
            () => {
              send(push, { type: "reservation", id: effect.request.id, result });
            },
            undefined,
            true,
          );
          break;
        }
        case "wait-over":
          if (closeConfirmed.has(push)) closeConfirmedAtWait.add(arbiter.push);
          waits.push({
            push: arbiter.push,
            at: now,
            status: effect.status,
            count: visible.filter((v) => v.push === arbiter.push).length,
            ...(effect.reason === undefined ? {} : { reason: effect.reason }),
          });
          break;
        case "recheck": {
          const old = work.findIndex((task) => task.timer === push);
          if (old !== -1) work.splice(old, 1);
          if (effect.at !== undefined)
            schedule(
              effect.at,
              () => {
                send(push, { type: "timer" });
              },
              push,
            );
          break;
        }
        case "close-legacy": {
          closeStarted.set(push, now);
          const delay = script.closeDelay;
          const targets = visible.filter((v) => v.slot === "legacy" && v.job === "job");
          // The cutoff releases U. A later safe collection can still remove
          // the legacy instance and report the resulting physical list.
          if (delay !== undefined) {
            schedule(now + delay, () => {
              for (const target of targets) close(target.id);
              const sameJob = visible.filter((v) => v.job === "job");
              const cleared =
                sameJob.length < 2 ||
                sameJob.some((v) => v.slot === "U") ||
                sameJob.every((v) => v.slot !== "legacy");
              if (cleared) closeConfirmed.add(push);
              send(push, { type: "migration-close", cleared });
            });
          }
          break;
        }
        case "shorten-lease":
          shortenedLeases.set(`${push}:${effect.generation}`, effect.by);
          break;
        case "legacy-exception":
          exception = true;
          break;
        case "discard":
        case "legacy-excess":
        case "r2d-late":
        case "release":
        case "reservation":
        case "shown":
          break;
      }
    }
  }

  observe();
  for (const [push, arbiter] of arbiters.entries()) {
    schedule(arbiter.startedAt, () => {
      const count = visible.filter((v) => v.job === "job").length;
      const wouldAddThird =
        count >= 2 &&
        visible.some((v) => v.slot === "legacy" && v.job === "job") &&
        !visible.some((v) => v.slot === "U");
      send(push, { type: "migration", wouldAddThird, inheritedExcess: count >= 3 });
    });
  }
  for (const { at, push = 0, event } of script.inputs)
    schedule(at, () => {
      send(push, event);
    });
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
  if (script.staleClose) {
    const { at, slot, generation } = script.staleClose;
    schedule(at, () => {
      const unresolved = arbiters.some(
        (arbiter, index) =>
          (script.generations?.[index] ?? 0) === generation &&
          arbiter.requests.some((r) => r.slot === slot && r.result === "pending"),
      );
      if (unresolved) return;
      const current = visible.find((v) => v.slot === slot && v.job === "job");
      if (current) close(current.id);
    });
  }

  for (;;) {
    const at = Math.min(...work.map((task) => task.at));
    if (at > (script.horizon ?? 3000)) break;
    now = at;
    const passive = work.findIndex((task) => task.at === at && task.passive === true);
    // Reservation results only emit a record, so their order commutes with
    // arbitration and visibility. Run one canonical order for those events.
    const indices =
      passive === -1 ? work.flatMap((task, index) => (task.at === at ? [index] : [])) : [passive];
    const choice = indices.length > 1 ? (choices[ties.push(indices.length) - 1] ?? 0) : 0;
    const [task] = work.splice(indices[choice] ?? -1, 1);
    if (!task) throw new Error("missing scheduled event");
    task.run();
  }
  return {
    invalidIncrease,
    observed,
    max,
    maxWithoutException,
    initial,
    closeConfirmedAtWait,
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

const migrationSlowSuccess: Script = {
  ...migration,
  closeDelay: 350,
  outcomes: { U: [shown(500)], T: [] },
};

const migrationCutoff = 1950;

test("L87 P-lo: reserve time for U even when legacy close succeeds at 2200", () => {
  const run = simulate(migrationSlowSuccess);
  expect(describeRequests(run.requests)).toEqual([["0:U:1", migrationCutoff, "shown"]]);
  expect(run.waits).toEqual([{ push: "0", at: 2450, count: 1, status: "shown" }]);
  expect(run.max).toBe(2);
});

test.each([
  { closeAt: 1949, issueAt: 1949, peak: 2, exception: false },
  { closeAt: 1950, issueAt: 1950, peak: 2, exception: false },
  { closeAt: 1951, issueAt: 1950, peak: 3, exception: true },
  { closeAt: 2200, issueAt: 1950, peak: 3, exception: true },
])("L87 P-hi: immediate U with close at $closeAt", ({ closeAt, issueAt, peak, exception }) => {
  const run = simulate({ ...migration, closeDelay: closeAt - 1850 });
  expect(describeRequests(run.requests)).toEqual([["0:U:1", issueAt, "shown"]]);
  expect({ max: run.max, exception: run.exception }).toEqual({ max: peak, exception });
  expect(diagnose(run)).toBe(true);
});

test("t213-4 migration: bounded close must precede a show that would make three", () => {
  const run = simulate(migration);
  expect(run.maxWithoutException).toBe(2);
  expect(run.waits).toEqual([{ push: "0", at: 1950, count: 1, status: "shown" }]);
});

test("t213-4 late T: lend at 2290, issue at 2330, and still try U #2 before D", () => {
  const run = simulate(lateRetry);
  const leases = run.trace.filter(({ effect }) => effect.type === "prepare");
  expect(leases.map(({ push, at }) => [push, at])).toEqual([[0, 2290]]);
  expect(describeRequests(run.requests).slice(0, 2)).toEqual([
    ["0:T:1", 2330, "pending"],
    ["0:U:1", 1850, "rejected"],
  ]);
  expect(run.waits[0]).toMatchObject({ count: 1, status: "shown" });
  expect(run.requests.find((r) => r.id === "0:U:2")?.at).toBeLessThan(2500);
});

const general: Individual = { id: "general", kind: "general", preparation: 700, delay: 0 };
const automatic: Individual = {
  ...approval(0, "automatic"),
  kind: "automatic",
  eligibleAfterCommon: true,
};
const cRetry: Individual = { ...approval(40), preparationDelays: [350, 40] };
const w1: Individual = { ...general, delay: 120 + 120 + 160 };
const w2: Individual = { ...general, delay: 50 };
const success = { T: [shown()], U: [shown()] };
const rejectAll = [reject(), reject(), reject()];
const latePrepared = { ...lateRetry, outcomes: { ...lateRetry.outcomes, T: [shown()] } };

interface Regression {
  name: string;
  script: Script;
  requests?: readonly [string, number][];
  late?: boolean;
}

const regressions: readonly Regression[] = [
  {
    name: "Z1",
    script: {
      inputs: [candidate(240, general)],
      candidates: [general],
      outcomes: { T: [reject(840)], U: [shown()] },
    },
    requests: [
      ["0:T:1", 240],
      ["0:U:1", 840],
    ],
  },
  {
    name: "Z2",
    script: {
      inputs: [candidate(240, general)],
      candidates: [general],
      outcomes: { T: [reject(1260), reject(), reject()], U: [shown()] },
    },
    requests: [
      ["0:T:1", 240],
      ["0:U:1", 840],
    ],
  },
  {
    name: "Z3",
    script: {
      inputs: [common(1500), candidate(1800, automatic)],
      candidates: [automatic],
      outcomes: { T: [shown()], U: [reject(400), reject(), reject()] },
    },
    requests: [
      ["0:U:1", 1500],
      ["0:T:1", 1900],
    ],
  },
  {
    name: "W1 / inside lease (120 + 120 + 160)",
    script: {
      inputs: [fallback(0, true), candidate(0, w1)],
      candidates: [w1],
      seed: [oldT],
      outcomes: { T: [shown()], U: [shown(150)] },
    },
    requests: [["0:T:1", 400]],
  },
  {
    name: "W1 / outside lease",
    script: {
      inputs: [fallback(0, true), candidate(400, w1)],
      candidates: [w1],
      seed: [oldT],
      outcomes: { T: [shown()], U: [shown(150)] },
    },
    requests: [["0:U:1", 350]],
  },
  {
    name: "W2 / before lease",
    script: {
      inputs: [fallback(0, true), candidate(351, w2)],
      candidates: [w2],
      seed: [oldT],
      outcomes: { T: [shown()], U: [shown(150)] },
    },
    requests: [["0:U:1", 350]],
  },
  {
    name: "W2 / inside lease",
    script: {
      inputs: [fallback(0, true), candidate(349, w2)],
      candidates: [w2],
      seed: [oldT],
      outcomes: { T: [shown()], U: [shown(150)] },
    },
    requests: [["0:T:1", 399]],
  },
  ...[2150, 2310].map((at) => ({
    name: `A / ${at}`,
    script: {
      inputs: [common(1500), candidate(at, automatic)],
      candidates: [automatic],
      outcomes: { T: [shown()], U: [reject(1100), reject(), reject()] },
    },
  })),
  {
    name: "B",
    script: {
      inputs: [candidate(1500, general)],
      candidates: [general],
      outcomes: { T: [reject(1010), reject(), reject()], U: [reject(), shown()] },
    },
    requests: [
      ["0:T:1", 1500],
      ["0:U:1", 2100],
      ["0:U:2", 2100],
    ],
  },
  {
    name: "C / fresh lease after U exhaustion",
    script: {
      inputs: [common(1500), candidate(1900, cRetry)],
      candidates: [cRetry],
      outcomes: { T: [shown()], U: rejectAll },
    },
    requests: [
      ["0:U:1", 1500],
      ["0:U:2", 1500],
      ["0:U:3", 1500],
      ["0:T:1", 2290],
    ],
  },
  {
    name: "H2 / general must settle before a final show",
    script: {
      inputs: [candidate(900, general), candidate(1100, automatic)],
      candidates: [general, automatic],
      outcomes: { T: [shown(300), shown()], U: [shown()] },
    },
    requests: [
      ["0:T:1", 900],
      ["0:T:2", 1200],
    ],
  },
  {
    name: "H3 / one generation, two pushes",
    script: {
      inputs: [
        candidate(900, general),
        input(1050, { type: "candidate", candidate: automatic }, 1),
      ],
      candidates: [general, automatic],
      starts: [0, 1000],
      generations: [0, 0],
      outcomes: { T: [shown(500)], U: [shown()] },
    },
    requests: [
      ["0:T:1", 900],
      ["1:U:1", 1050],
    ],
  },
  ...(["rejected", "timeout"] as const).map((reservation) => ({
    name: `t213-2 / reservation ${reservation}`,
    script: { inputs: [common(1500)], reservation, outcomes: success },
  })),
  {
    name: "t213-2 / U bypasses blocked T queue",
    script: {
      inputs: [input(1499, { type: "blocked", value: true }), common(1500)],
      outcomes: success,
    },
    requests: [["0:U:1", 1499]],
  },
  {
    name: "t213-2 / 2310 + 40",
    script: {
      inputs: [fallback(1500, true), candidate(2310, lateApproval)],
      candidates: [lateApproval],
      outcomes: { T: [shown()], U: ["pending"] },
    },
    requests: [
      ["0:U:1", 1850],
      ["0:T:1", 2350],
    ],
  },
  {
    name: "t213-2 / revoke pending lease when U succeeds",
    script: {
      inputs: [fallback(1500, true), candidate(2310, lateApproval)],
      candidates: [lateApproval],
      outcomes: { T: [shown()], U: [shown(475)] },
    },
    requests: [["0:U:1", 1850]],
  },
  {
    name: "t213-2 / 2510 candidate, 2520 rejection",
    script: {
      inputs: [fallback(1500, true), candidate(2510, lateApproval)],
      candidates: [lateApproval],
      outcomes: { T: [shown()], U: [reject(670)] },
    },
    late: true,
    requests: [
      ["0:U:1", 1850],
      ["0:T:1", 2560],
    ],
  },
  {
    name: "t213-3 / 2330 successful T, U #2 remains unused",
    script: latePrepared,
    requests: [
      ["0:U:1", 1850],
      ["0:T:1", 2330],
    ],
  },
  {
    name: "t213-4 / 2330 pending T",
    script: lateRetry,
    requests: [
      ["0:U:1", 1850],
      ["0:T:1", 2330],
      ["0:U:2", 2331],
    ],
  },
  { name: "t213-4 / migration close completes", script: migration, requests: [["0:U:1", 1950]] },
  {
    name: "L87 / close at 2200, slow U success",
    script: migrationSlowSuccess,
    requests: [["0:U:1", migrationCutoff]],
  },
  {
    name: "L87 / close at 2200, immediate U success",
    script: { ...migration, closeDelay: 350 },
    requests: [["0:U:1", migrationCutoff]],
  },
  {
    name: "L85 / migration close times out",
    script: { ...migration, closeDelay: undefined },
    requests: [["0:U:1", migrationCutoff]],
  },
  {
    name: "L85 / inherited excess, recover before U",
    script: {
      ...migration,
      seed: [
        oldT,
        legacy,
        { ...legacy, id: "old-temporary-2" },
        { ...legacy, id: "old-temporary-3" },
      ],
    },
    requests: [["0:U:1", 1950]],
  },
  {
    name: "D7 / tick followed by cleanup wake",
    script: {
      inputs: [common(1500)],
      wakes: [
        { at: 1501, action: "approval" },
        { at: 32501, action: "close" },
      ],
      horizon: 32501,
      outcomes: success,
    },
  },
  {
    name: "D7 / later wake followed by cleanup",
    script: {
      inputs: [common(1500)],
      wakes: [
        { at: 30000, action: "approval" },
        { at: 33000, action: "close" },
      ],
      horizon: 33000,
      outcomes: success,
    },
  },
];

// oxlint-disable-next-line vitest/no-conditional-in-test, vitest/no-conditional-expect -- checks are selected by the fixed script
/* oxlint-disable vitest/no-conditional-in-test, vitest/no-conditional-expect -- per-script assertions */
test.each(regressions)("$name", ({ name, script, requests, late }) => {
  const run = simulate(script);
  for (const order of allOrders(script)) verifyProperties(script, order);
  expect(run.invalidIncrease).toBe(false);
  expect(
    run.requests
      .map(({ id, at }) => [id, at])
      .toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
  ).toEqual(
    requests
      ? [...requests].toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
      : expect.arrayContaining([
          [
            name.startsWith("A /") ? "0:T:1" : "0:U:1",
            name.startsWith("A /") ? script.inputs[1]?.at : 1500,
          ],
        ]),
  );
  if (late === true)
    expect(run.trace.some(({ effect }) => effect.type === "shown" && effect.late)).toBe(true);
  else expect(run.waits.every((wait) => wait.count >= 1)).toBe(true);
  if (name.startsWith("W")) expect(run.maxOwn).toEqual([1]);
  if (name.startsWith("D7")) {
    expect(run.overlaps.at(-1)).toMatchObject({
      code: "notice-overlap",
      start: script.wakes?.[0]?.at,
      end: script.wakes?.[1]?.at,
    });
  }
  if (name.includes("times out")) expect(run.max).toBe(3);
  if (name.startsWith("C ")) {
    expect(run.trace.filter(({ effect }) => effect.type === "prepare").map(({ at }) => at)).toEqual(
      [1900, 2250],
    );
    expect(run.trace.filter(({ effect }) => effect.type === "release")).toHaveLength(1);
  }
});

/* oxlint-enable vitest/no-conditional-in-test, vitest/no-conditional-expect */
function* allOrders(
  script: Script,
  choices: readonly number[] = [],
): Generator<ReturnType<typeof simulate>> {
  const run = simulate(script, choices);
  const next = run.ties[choices.length];
  if (next === undefined) {
    yield run;
    return;
  }
  for (let option = 0; option < next; option++) {
    yield* allOrders(script, [...choices, option]);
  }
}

function matchesOverlap(
  record: NoticeOverlap | undefined,
  start: number,
  end: number | undefined,
  members: ReadonlyMap<string, NoticeInstance>,
) {
  const code = [...members.values()].some(({ slot }) => slot === "legacy")
    ? "notice-legacy-overlap"
    : "notice-overlap";
  return (
    record !== undefined &&
    record.code === code &&
    record.start === start &&
    record.end === end &&
    record.instances.length === members.size &&
    new Set(record.instances.map(({ id }) => id)).size === members.size &&
    record.instances.every(({ id, slot, push }) => {
      const expected = members.get(id);
      return expected !== undefined && expected.slot === slot && expected.push === push;
    })
  );
}

function diagnose(run: ReturnType<typeof simulate>) {
  // Derive an episode from physical observations. It stays open across
  // replacements, and its members retain the ownership observed by the OS.
  const members = new Map<string, NoticeInstance>();
  let start = 0;
  let next = 0;
  for (const { at, instances } of run.observed) {
    const previous = members.size;
    if (instances.length >= 2) {
      if (previous === 0) start = at;
      for (const instance of instances) members.set(instance.id, instance);
      if (
        members.size > previous &&
        !matchesOverlap(run.overlaps[next++], start, undefined, members)
      )
        return false;
    } else if (previous > 0) {
      if (!matchesOverlap(run.overlaps[next++], start, at, members)) return false;
      members.clear();
    }
  }
  return next === run.overlaps.length;
}

// Project the earliest permitted U attempts from the script and the preceding
// T ownership history. Lease deadlines, E1 timers and exception effects from
// the arbiter are not inputs. Score OS replies only at the derived issue time.
type Run = ReturnType<typeof simulate>;

function commonStart(inputs: readonly Input[], startsAt: number) {
  const explicit = inputs.find(
    ({ event }) => event.type === "common" || event.type === "foreground",
  );
  const fallbackInput = inputs.find(({ event }) => event.type === "fallback");
  const byFallback =
    fallbackInput?.event.type === "fallback"
      ? fallbackInput.at + (fallbackInput.event.preparing ? 350 : 0)
      : startsAt + 1850;
  return Math.min(explicit?.at ?? Infinity, byFallback);
}

function afterIndividual(
  scripted: Reply | undefined,
  requestAt: number,
  deadline: number,
  retry: boolean,
) {
  const ordinary = Math.min(requestAt + 600, Math.max(requestAt + 200, deadline - 200));
  const overlap = retry ? Math.min(ordinary, Math.max(requestAt + 1, deadline - 200)) : ordinary;
  if (scripted === undefined || scripted === "pending") return overlap;
  const settles = requestAt + scripted.delay;
  if (scripted.result === "rejected") return Math.min(settles, overlap);
  return settles < overlap ? Infinity : overlap;
}

// These scripts have one decision before the first request. Derive its
// ownership from arrival and Q rather than accepting the order in the trace.
function firstOpportunity(script: Script) {
  if (
    script.inputs.length !== 2 ||
    (script.starts?.length ?? 1) !== 1 ||
    (script.seed?.length ?? 0) !== 0 ||
    (script.wakes?.length ?? 0) !== 0
  )
    return null;
  const startsAt = script.starts?.[0] ?? 0;
  const startFallback = script.inputs.find(({ event }) => event.type === "fallback");
  const arrival = script.inputs.find(({ event }) => event.type === "candidate");
  if (startFallback?.event.type !== "fallback" || arrival?.event.type !== "candidate") return null;
  const candidateId = arrival.event.candidate.id;
  const item = script.candidates?.find(({ id }) => id === candidateId);
  if (item === undefined || item.abandon !== undefined || item.preparationDelays !== undefined)
    return null;
  const q = Math.min(startsAt + 1500, startFallback.at) + (startFallback.event.preparing ? 350 : 0);
  const reserve = startsAt + 2100;
  if (arrival.at === q || arrival.at < startsAt || (script.horizon ?? 3000) <= reserve) return null;
  if (arrival.at > q) return { slot: "U" as const, at: q };
  const by = Math.min(arrival.at + item.preparation, reserve);
  const prepared = arrival.at + item.delay;
  return prepared < by
    ? { slot: "T" as const, at: prepared, leaseAt: arrival.at }
    : { slot: "U" as const, at: by, leaseAt: arrival.at };
}

function obeysFirstOpportunity(script: Script, run: Run) {
  const expected = firstOpportunity(script);
  if (expected === null) return true;
  const first = run.trace.find(({ effect }) => effect.type === "show");
  const lease = run.trace.find(({ effect }) => effect.type === "prepare");
  return (
    first?.effect.type === "show" &&
    first.effect.request.slot === expected.slot &&
    first.at === expected.at &&
    (expected.leaseAt === undefined
      ? lease === undefined || lease.at >= first.at
      : lease?.at === expected.leaseAt)
  );
}

function afterMigration(
  script: Script,
  run: Run,
  push: string,
  startsAt: number,
  offeredAt: number,
) {
  if (run.initial < 2 || script.seed?.some(({ slot }) => slot === "legacy") !== true)
    return offeredAt;
  const attempt = run.trace.find(
    ({ push: owner, effect }) => String(owner) === push && effect.type === "close-legacy",
  );
  const confirmedAt = (attempt?.at ?? offeredAt) + (script.closeDelay ?? Infinity);
  if (run.initial >= 3) return Math.max(offeredAt, confirmedAt);
  const cutoff = Math.max(offeredAt, Math.min(offeredAt + 500, startsAt + 1950));
  return Math.max(offeredAt, Math.min(confirmedAt, cutoff));
}

function timelyCommon(script: Script, run: Run, push: string, by: number) {
  const startsAt = script.starts?.[Number(push)] ?? 0;
  const inputs = script.inputs.filter((entry) => String(entry.push ?? 0) === push);
  const outcomes = push === "1" ? (script.secondOutcomes ?? script.outcomes) : script.outcomes;
  const T = run.requests.filter((request) => request.push === push && request.slot === "T");
  const U = run.requests.filter((request) => request.push === push && request.slot === "U");
  // Equal timestamps still preserve causal order. A T that preceded a U
  // cannot delay that U's retry for a second time.
  const showOrder = new Map(
    run.trace.flatMap(({ effect }, index) =>
      effect.type === "show" ? [[effect.request.id, index] as const] : [],
    ),
  );
  let from = commonStart(inputs, startsAt);
  let previousResult = startsAt;
  for (const [index, reply] of outcomes.U.entries()) {
    const actual = U[index];
    const since = previousResult;
    const previous = U[index - 1];
    const before = actual === undefined ? Infinity : (showOrder.get(actual.id) ?? Infinity);
    const after = previous === undefined ? -Infinity : (showOrder.get(previous.id) ?? -Infinity);
    const earlierT = T.findIndex((request) => {
      const order = showOrder.get(request.id) ?? Infinity;
      return request.at >= since && request.at < by && order > after && order < before;
    });
    const request = T[earlierT];
    if (request === undefined) {
      const offer = from;
      const lease = run.trace.find(
        ({ push: owner, at, effect }) =>
          String(owner) === push &&
          effect.type === "prepare" &&
          at >= since &&
          at <= offer &&
          at < by,
      );
      if (lease?.effect.type === "prepare") {
        const reserve = startsAt + (index === 0 ? 2100 : 2499);
        from = Math.max(from, Math.min(lease.at + lease.effect.candidate.preparation, reserve));
      }
    } else {
      const ready = afterIndividual(outcomes.T[earlierT], request.at, startsAt + 2500, index > 0);
      from = index === 0 ? ready : Math.max(from, ready);
    }
    if (index === 0) from = afterMigration(script, run, push, startsAt, from);
    const earliest = Math.min(actual?.at ?? Infinity, from);
    if (reply === "pending" || earliest >= by) return false;
    const resultAt = earliest + reply.delay;
    if (reply.result === "shown") return resultAt < by;
    from = resultAt;
    previousResult = (actual?.at ?? earliest) + reply.delay;
  }
  return false;
}

// Independently scoring the next T attempt also catches a ready candidate
// discarded while common owns the slot. Earlier T attempts must be rejected.
function missingSuccess(script: Script, run: Run, push: string, by: number): Slot | null {
  if (timelyCommon(script, run, push, by)) return "U";
  const startsAt = script.starts?.[Number(push)] ?? 0;
  const inputs = script.inputs.filter((entry) => String(entry.push ?? 0) === push);
  const outcomes = push === "1" ? (script.secondOutcomes ?? script.outcomes) : script.outcomes;
  const T = run.requests.filter((request) => request.slot === "T" && request.push === push);
  const U = run.requests.filter((request) => request.slot === "U" && request.push === push);
  const arrival = inputs.find(({ event }) => event.type === "candidate");
  if (arrival?.event.type !== "candidate") return null;
  const target = arrival.event.candidate.id;
  const item = script.candidates?.find(({ id }) => id === target);
  if (
    !item ||
    item.abandon ||
    inputs.some(
      ({ event }) =>
        event.type === "blocked" || event.type === "foreground" || event.type === "invalid",
    )
  )
    return null;
  let from = Math.max(startsAt, arrival.at);
  for (const [index, reply] of outcomes.T.entries()) {
    if (reply === "pending") return null;
    const issued = T[index]?.at;
    const ready = from;
    const opposite = U.findLastIndex((request) => request.at <= (issued ?? by));
    const u = U[opposite];
    if (u !== undefined) {
      const other = outcomes.U[opposite];
      const released =
        other !== undefined && other !== "pending" && other.result === "rejected"
          ? u.at + other.delay
          : afterIndividual(other, u.at, startsAt + 2500, index > 0);
      from = Math.max(ready, released);
    }
    const prepared = from + item.delay;
    const reserve = u === undefined && run.initial < 3 ? startsAt + 2100 : by;
    const legal = item.delay < item.preparation && prepared < reserve ? prepared : Infinity;
    const issue = Math.min(issued ?? Infinity, legal);
    if (issue >= by) return null;
    const resultAt = issue + reply.delay;
    if (reply.result === "shown") return resultAt < by ? "T" : null;
    from = resultAt;
  }
  return null;
}

const edges = [350, 600, 700, 1500, 1850, migrationCutoff, 2100, 2300, 2500];
const times = [
  ...new Set([
    ...Array.from({ length: 61 }, (_, index) => index * 50),
    ...edges.flatMap((edge) => [edge - 1, edge, edge + 1]),
  ]),
].toSorted((a, b) => a - b);

function* timingGrid(): Generator<Script> {
  for (const at of times) {
    const item = approval(0);
    yield {
      inputs: [fallback(1500, true), candidate(at, item)],
      candidates: [item],
      outcomes: { T: [shown()], U: ["pending"] },
    };
    yield {
      inputs: [candidate(240, general)],
      candidates: [general],
      outcomes: { T: [reject(at)], U: [shown()] },
    };
    yield {
      inputs: [common(1500), candidate(1800, automatic)],
      candidates: [automatic],
      outcomes: { T: [shown()], U: [reject(at)] },
    };
    yield {
      inputs: [common(1500), candidate(at, automatic)],
      candidates: [automatic],
      outcomes: { T: [shown()], U: [reject(1100), reject(), reject()] },
    };
    yield { ...migration, closeDelay: at };
    yield { ...lateRetry, inputs: [fallback(1500, true), candidate(at, lateApproval)] };
  }
}

function* migrationTimingGrid(): Generator<Script> {
  for (const closeAt of [1949, 1950, 1951, 2200]) {
    for (const delay of [...times, 549, 551]) {
      yield { ...migration, closeDelay: closeAt - 1850, outcomes: { U: [shown(delay)], T: [] } };
    }
  }
}

function* reviewGrid(): Generator<Script> {
  for (const { script } of lateIssueCases) yield script;
  for (const closeDelay of [50, 99, 100, 101, 249, 250, 251, 300])
    yield inheritedRecovery(closeDelay);
  yield { ...migration, closeDelay: 50, seed: inheritedSeed, outcomes: { T: [], U: rejectAll } };
  // E1 from an early T leaves enough time for a slow OS reply. A late
  // submission of the very same U attempt would miss the deadline.
  for (const at of [350, 400, 450]) {
    yield {
      inputs: [candidate(at, general)],
      candidates: [general],
      outcomes: { T: ["pending"], U: [shown(1400)] },
    };
  }
  for (const e1At of [1949, 1950, 1951, 2000]) {
    for (const closeDelay of [0, 100, undefined]) {
      yield {
        ...migration,
        inputs: [candidate(e1At - 600, general)],
        candidates: [general],
        closeDelay,
        outcomes: { T: ["pending"], U: [reject(), shown()] },
      };
    }
  }
  for (const at of [1900, 1950, 2000, 2100]) {
    yield {
      ...migration,
      inputs: [fallback(1500, true), candidate(at, inheritedReplacement)],
      candidates: [inheritedReplacement],
      outcomes: success,
      closeDelay: undefined,
      seed: inheritedSeed,
    };
  }
  yield { ...migration, closeDelay: undefined, seed: inheritedSeed };
  yield {
    ...migration,
    closeDelay: undefined,
    starts: [0, 50],
    generations: [0, 1],
    inputs: [common(1850), input(1900, { type: "common", reason: "unknown" }, 1)],
  };
  const overrun = approval(300);
  yield {
    ...lateRetry,
    inputs: [fallback(1500, true), candidate(2289, overrun)],
    candidates: [overrun],
  };
}

test("L87 at the cutoff explores both confirmation-first and timer-first orders", () => {
  const runs = [...allOrders({ ...migration, inputs: [fallback(1499, true)], closeDelay: 101 })];
  expect(new Set(runs.map((run) => run.max))).toEqual(new Set([2, 3]));
  expect(new Set(runs.map((run) => run.requests[0]?.at))).toEqual(new Set([migrationCutoff]));
  expect(runs.map((run) => run.invalidIncrease)).not.toContain(true);
  expect(runs.map((run) => diagnose(run))).not.toContain(false);
});

function outcomeWords(delay: number): Reply[][] {
  const replies: Reply[] = [shown(delay), reject(delay), "pending"];
  return triples(replies);
}

function triples(replies: readonly Reply[]): Reply[][] {
  return replies.flatMap((a) => replies.flatMap((b) => replies.map((c) => [a, b, c])));
}

function* outcomeGrid(full: boolean, shard: number): Generator<Script> {
  const publicationTimes = full ? times : [1000, 1500, 2100];
  const delays = full ? times : [0, 50, 200];
  let index = 0;
  for (const at of publicationTimes) {
    for (const delay of delays) {
      const outcomes = outcomeWords(delay);
      for (const T of outcomes) {
        for (const U of outcomes) {
          // oxlint-disable-next-line eslint/max-depth -- the dimensions form a Cartesian product
          if (full && index++ % 16 !== shard) continue;
          yield { inputs: [candidate(at, general)], candidates: [general], outcomes: { T, U } };
        }
      }
    }
  }
}

function* independentOutcomes(shard: number): Generator<Script> {
  const words = triples([
    "pending",
    shown(),
    shown(50),
    shown(200),
    reject(),
    reject(50),
    reject(200),
  ]);
  let index = 0;
  for (const at of [1000, 1500, 2050]) {
    for (const T of words) {
      for (const U of words) {
        if (index++ % 16 === shard) {
          yield { inputs: [candidate(at, general)], candidates: [general], outcomes: { T, U } };
        }
      }
    }
  }
}

// oxlint-disable-next-line eslint/max-depth -- cartesian product of bounded traffic dimensions
function* trafficGrid(): Generator<Script> {
  for (const seedCount of [0, 1, 2, 3]) {
    const seed = [
      oldT,
      ...Array.from({ length: seedCount }, (_, index) => ({
        ...legacy,
        id: `old-temporary-${index}`,
      })),
    ];
    for (const pushes of [1, 2]) {
      for (const generations of pushes === 1
        ? [[0]]
        : [
            [0, 0],
            [0, 1],
          ]) {
        for (const wakeCount of [0, 1, 2]) {
          // oxlint-disable-next-line eslint/max-depth -- the dimensions form a Cartesian product
          for (const stagger of [0, 50, 150]) {
            const starts = pushes === 1 ? [0] : [0, stagger];
            yield {
              inputs: starts.map((at, push) =>
                input(at + 1500, { type: "common", reason: "unknown" }, push),
              ),
              starts,
              generations,
              seed,
              closeDelay: 100,
              wakes: [
                { at: 1800, action: "approval" as const },
                { at: 1850, action: "close" as const },
              ].slice(0, wakeCount),
              outcomes: success,
            };
          }
        }
      }
    }
  }
}

function issuedTrace(run: ReturnType<typeof simulate>) {
  return JSON.stringify(
    run.trace.flatMap(({ at, effect }) =>
      effect.type === "show" ? [[at, effect.request.id, effect.request.candidate?.kind]] : [],
    ),
  );
}

function scriptKey(script: Script) {
  return JSON.stringify([
    script.inputs,
    script.outcomes.T,
    script.outcomes.U,
    script.candidates,
    script.closeDelay,
    script.reservation,
    script.seed,
    script.starts,
    script.generations,
    script.secondOutcomes,
    script.wakes,
    script.horizon,
    script.staleClose,
  ]);
}

function waitEndsOnTime(script: Script, run: Run) {
  const horizon = script.horizon ?? 3000;
  for (const [push, startedAt] of (script.starts ?? [0]).entries()) {
    const end = Math.min(
      startedAt + 2500,
      ...script.inputs
        .filter(({ event, push: owner }) => event.type === "end" && (owner ?? 0) === push)
        .map(({ at }) => at),
    );
    const waits = run.waits.filter((wait) => wait.push === String(push));
    const wait = waits[0];
    if (waits.length > 1 || (wait === undefined && end <= horizon)) return false;
    if (wait !== undefined && (wait.at < startedAt || wait.at > end)) return false;
  }
  return true;
}

function verifyProperties(script: Script, run: ReturnType<typeof simulate>) {
  if (!waitEndsOnTime(script, run)) {
    throw new Error(JSON.stringify({ script, property: "P-lo wait-over", waits: run.waits }));
  }
  if (run.invalidIncrease || !diagnose(run)) {
    throw new Error(
      JSON.stringify({ script, property: run.invalidIncrease ? "P-hi" : "P-diag", run }),
    );
  }
  let osLimited = 0;
  let legacyExcess = 0;
  for (const wait of run.waits) {
    if (wait.count >= 1) continue;
    const missing = missingSuccess(script, run, wait.push, wait.at);
    if (missing) throw new Error(JSON.stringify({ script, property: "P-lo", missing, wait, run }));
    if (
      run.initial >= 3 &&
      !run.closeConfirmedAtWait.has(wait.push) &&
      wait.status === "unshown" &&
      wait.reason !== "legacy-excess"
    ) {
      throw new Error(JSON.stringify({ script, property: "legacy-excess classification", wait }));
    }
    if (wait.reason === "legacy-excess") {
      const diagnostic = run.trace.some(
        ({ effect }) =>
          effect.type === "legacy-excess" && effect.push === wait.push && effect.at === wait.at,
      );
      if (run.initial < 3 || run.closeConfirmedAtWait.has(wait.push) || !diagnostic) {
        throw new Error(JSON.stringify({ script, property: "legacy-excess", wait, run }));
      }
      legacyExcess++;
    } else {
      osLimited++;
    }
  }
  return { osLimited, legacyExcess };
}

/* oxlint-disable eslint/max-depth -- check each push within each interleaving of each script */
function runGrid() {
  const periodic = process.env["RIME_NOTICE_GRID_SHARD"];
  const shard = Number(periodic);
  if (periodic !== undefined && (!Number.isInteger(shard) || shard < 0 || shard >= 16)) {
    throw new Error("RIME_NOTICE_GRID_SHARD must be an integer from 0 to 15");
  }
  const start = performance.now();
  const targets = regressions.map(({ name, script }) => ({
    name,
    trace: issuedTrace(simulate(script)),
    script: scriptKey(script),
  }));
  const matchedIssueTrace = new Set<string>();
  const matchedScript = new Set<string>();
  let scripts = 0;
  let schedules = 0;
  let osLimited = 0;
  let legacyExcess = 0;
  let migrations = 0;
  const grids =
    periodic === undefined
      ? [timingGrid(), migrationTimingGrid(), reviewGrid(), outcomeGrid(false, 0), trafficGrid()]
      : [
          outcomeGrid(true, shard),
          independentOutcomes(shard),
          [...migrationTimingGrid(), ...reviewGrid()].filter((_, index) => index % 16 === shard),
        ];
  for (const grid of grids) {
    for (const script of grid) {
      scripts++;
      const key = scriptKey(script);
      for (const target of targets) if (target.script === key) matchedScript.add(target.name);
      for (const run of allOrders(script)) {
        schedules++;
        if (run.exception) migrations++;
        const limited = verifyProperties(script, run);
        osLimited += limited.osLimited;
        legacyExcess += limited.legacyExcess;
        const trace = issuedTrace(run);
        for (const target of targets)
          if (target.trace === trace) matchedIssueTrace.add(target.name);
      }
    }
  }
  return {
    periodic: periodic ?? "CI",
    scripts,
    schedules,
    osLimited,
    legacyExcess,
    migrations,
    elapsedMs: Math.round(performance.now() - start),
    matchedIssueTrace: [...matchedIssueTrace],
    matchedScript: [...matchedScript],
  };
}
/* oxlint-enable eslint/max-depth */

test("model grid: visibility, physical peak, and overlap diagnostics", () => {
  const report = runGrid();
  // oxlint-disable-next-line eslint/no-console -- model-checking coverage and timing evidence
  console.info(JSON.stringify(report));
  expect(report.schedules).toBeGreaterThan(0);
}, 900_000);

test("S7 preserves one last turn for U when a late preparation overruns", () => {
  const slow = approval(300);
  const run = simulate({
    ...lateRetry,
    inputs: [fallback(1500, true), candidate(2289, slow)],
    candidates: [slow],
  });
  expect(describeRequests(run.requests)).toEqual([
    ["0:U:1", 1850, "rejected"],
    ["0:U:2", 2499, "shown"],
  ]);
  expect(run.waits).toEqual([{ push: "0", at: 2499, count: 1, status: "shown" }]);
});

test("N1: the unowned Q turn offers U before a candidate arriving after Q", () => {
  const item = approval(40);
  const script: Script = {
    inputs: [fallback(1500, true), candidate(1851, item)],
    candidates: [item],
    outcomes: { T: ["pending"], U: [shown(649)] },
  };
  const run = simulate(script);
  expect(obeysFirstOpportunity(script, run)).toBe(true);
  expect(run.waits).toEqual([{ push: "0", at: 2499, count: 1, status: "shown" }]);
});

test("N1: the Q turn holds a new lease while the selected U is clearing a legacy slot", () => {
  const machine = new NotificationArbiter("push", 0, 4000);
  machine.dispatch(1400, { type: "migration", wouldAddThird: true });
  machine.dispatch(1500, { type: "fallback", preparing: true });
  expect(machine.dispatch(1850, { type: "timer" })).toContainEqual({
    type: "close-legacy",
    by: 1950,
  });
  expect(
    machine
      .dispatch(1851, {
        type: "candidate",
        candidate: approval(700),
      })
      .map(({ type }) => type),
  ).toEqual(["recheck"]);
  const clear = machine.dispatch(1920, { type: "migration-close", cleared: true });
  expect(clear.find(({ type }) => type === "show")).toMatchObject({
    request: { slot: "U", at: 1920 },
  });
});

test("N2: E1 holds a late T until D minus 200 ms", () => {
  const item = approval(250);
  const run = simulate({
    inputs: [fallback(1500, true), candidate(1800, item)],
    candidates: [item],
    outcomes: { T: ["pending"], U: [shown(175)] },
  });
  expect(describeRequests(run.requests)).toEqual([
    ["0:T:1", 2050, "pending"],
    ["0:U:1", 2300, "shown"],
  ]);
  expect(run.waits).toEqual([{ push: "0", at: 2475, count: 1, status: "shown" }]);
});

test("C8 defers the stale close during a new U in the same generation", () => {
  const run = simulate({
    inputs: [common(1500)],
    outcomes: { T: [], U: [shown(100)] },
    seed: [{ ...oldT, slot: "U", id: "old-common" }],
    staleClose: { at: 1550, slot: "U", generation: 0 },
  });
  expect(describeRequests(run.requests)).toEqual([["0:U:1", 1500, "shown"]]);
  expect(
    run.observed.map(({ at, instances }) => ({ at, ids: instances.map(({ id }) => id) })),
  ).toEqual([
    { at: 0, ids: ["old-common"] },
    { at: 1600, ids: ["0:U:1"] },
  ]);
});

test("K3a models independent preparation across two SW generations", () => {
  const run = simulate({
    inputs: [candidate(1500, general), input(1500, { type: "candidate", candidate: automatic }, 1)],
    starts: [0, 0],
    generations: [0, 1],
    candidates: [general, automatic],
    outcomes: { T: [shown(50)], U: ["pending"] },
  });
  expect(describeRequests(run.requests)).toEqual([
    ["0:T:1", 1500, "shown"],
    ["1:T:1", 1500, "shown"],
  ]);
  expect(run.max).toBe(1);
});

test("K3b records the allowed disappearance after a stale close from another generation", () => {
  const run = simulate({
    inputs: [candidate(1500, automatic)],
    candidates: [automatic],
    seed: [oldT],
    generations: [1],
    outcomes: { T: [shown()], U: [] },
    staleClose: { at: 1501, slot: "T", generation: 0 },
  });
  expect(run.waits).toEqual([{ push: "0", at: 1500, count: 1, status: "shown" }]);
  expect(run.visible).toEqual([]);
});

test("S29 denies an otherwise ready late final candidate after abort", () => {
  const run = simulate({
    inputs: [fallback(1500, true), candidate(2510, lateApproval), input(2540, { type: "invalid" })],
    candidates: [lateApproval],
    outcomes: { T: [shown()], U: [reject(670)] },
  });
  expect(describeRequests(run.requests)).toEqual([["0:U:1", 1850, "rejected"]]);
  expect(run.trace.find(({ effect }) => effect.type === "release")?.at).toBe(2540);
});

test("E2 issues a verified final once and links the two successful slots", () => {
  const run = simulate({
    inputs: [common(1500), candidate(1700, automatic)],
    candidates: [automatic],
    outcomes: success,
  });
  expect(run.requests.find(({ slot }) => slot === "T")?.overlap).toBe("E2");
  expect(run.maxOwn).toEqual([2]);
  expect(diagnose(run)).toBe(true);
});

test("R2d keeps an existing approval and does not issue a second U after late verification", () => {
  const run = simulate({
    inputs: [common(100), input(200, { type: "foreground" }), candidate(250, automatic)],
    candidates: [automatic],
    outcomes: success,
    seed: [oldT],
  });
  expect(run.visible.map(({ id }) => id)).toEqual(["old-approval", "0:U:1"]);
  expect(run.trace.filter(({ effect }) => effect.type === "r2d-late")).toHaveLength(1);
});

const inheritedSeed = [oldT, legacy, { ...legacy, id: "legacy-2" }];
const inheritedReplacement = approval(0, "safe-replacement");
const slowReplacement: Individual = { ...approval(800, "slow-replacement"), preparation: 700 };

function inheritedRecovery(closeDelay: number): Script {
  return {
    ...migration,
    inputs: [fallback(1500, true), candidate(1860, slowReplacement)],
    candidates: [slowReplacement],
    outcomes: success,
    closeDelay,
    seed: inheritedSeed,
  };
}

test.each([50, 100, 300])("G1 recovers the U reserve after a close delayed by %i ms", (delay) => {
  const run = simulate(inheritedRecovery(delay));
  expect(run.waits).toEqual([
    { push: "0", at: Math.max(2100, 1850 + delay), status: "shown", count: 1 },
  ]);
});

test("N3 delivers the shortened deadline to the preparation owner", () => {
  const script = inheritedRecovery(150);
  const run = simulate({
    ...script,
    inputs: [fallback(1500, true), candidate(1960, slowReplacement)],
  });
  const prepare = run.trace.find(({ effect }) => effect.type === "prepare")?.effect;
  expect(prepare).toMatchObject({ type: "prepare", by: 2500 });
  expect(run.trace.find(({ effect }) => effect.type === "shorten-lease")).toMatchObject({
    at: 2000,
    effect: {
      type: "shorten-lease",
      by: 2100,
      generation: 1,
    },
  });
});

const lateIssueCases: readonly { name: string; script: Script; lateAt: number }[] = [
  {
    name: "S9 T rejection",
    script: {
      inputs: [candidate(240, general)],
      candidates: [general],
      outcomes: { T: [reject(260), "pending"], U: [shown(1500)] },
    },
    lateAt: 1100,
  },
  {
    name: "first U reserve",
    script: {
      inputs: [fallback(1450, true), candidate(1501, slowReplacement)],
      candidates: [slowReplacement],
      outcomes: { T: ["pending"], U: [shown(350)] },
    },
    lateAt: 2201,
  },
  {
    name: "migration close budget",
    script: {
      ...migration,
      inputs: [common(1000)],
      closeDelay: 800,
      outcomes: { T: [], U: [shown(800)] },
    },
    lateAt: 1800,
  },
];

function withLateCommon(script: Script, lateAt: number) {
  const run = simulate(script);
  const requests = run.requests.map((request) =>
    request.slot === "U" ? { ...request, at: lateAt } : request,
  );
  return { ...run, requests };
}

test.each(lateIssueCases)("G2 recognizes a late issued U after $name", ({ script, lateAt }) => {
  expect(missingSuccess(script, withLateCommon(script, lateAt), "0", 2500)).toBe("U");
});

test("F1 replaces a safe T when inherited excess prevents U", () => {
  const run = simulate({
    ...migration,
    inputs: [fallback(1500, true), candidate(2000, inheritedReplacement)],
    candidates: [inheritedReplacement],
    outcomes: success,
    closeDelay: undefined,
    seed: inheritedSeed,
  });
  expect(run.waits).toEqual([{ push: "0", at: 2000, status: "shown", count: 1 }]);
  expect(run.max).toBe(3);
});

test.each([1949, 1950, 1951])("F4 issues U when E1 becomes eligible at %i", (e1At) => {
  const run = simulate({
    ...migration,
    inputs: [candidate(e1At - 600, general)],
    candidates: [general],
    outcomes: { T: ["pending"], U: [shown()] },
    closeDelay: undefined,
  });
  expect(run.waits).toEqual([{ push: "0", at: Math.max(e1At, 1950), status: "shown", count: 1 }]);
  expect(run.max).toBe(3);
});

test("L88 records the legacy-excess limitation when neither slot is safe", () => {
  const run = simulate({
    ...migration,
    closeDelay: undefined,
    seed: inheritedSeed,
  });
  expect(run.max).toBe(3);
  expect(run.requests).toHaveLength(0);
  expect(run.waits[0]?.reason).toBe("legacy-excess");
  expect(run.trace.map(({ effect }) => effect)).toContainEqual({
    type: "legacy-excess",
    code: "notice-legacy-overlap",
    push: "0",
    at: 2500,
  });
});

test("F5 a successful T can be replaced after the first-U reserve begins", () => {
  const run = simulate({
    inputs: [candidate(500, general), candidate(2200, inheritedReplacement)],
    candidates: [general, inheritedReplacement],
    outcomes: { T: [shown(), shown()], U: [shown()] },
  });
  expect(describeRequests(run.requests)).toEqual([
    ["0:T:1", 500, "shown"],
    ["0:T:2", 2200, "shown"],
  ]);
});

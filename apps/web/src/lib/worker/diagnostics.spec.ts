import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { freshFactory, tab } from "../storage/test-support.ts";
import { DIAGNOSTIC_LIMIT, WorkerDiagnostics } from "./diagnostics.ts";

beforeEach(() => {
  const scope = Object.defineProperty(function SimulatedServiceWorker() {}, Symbol.hasInstance, {
    value: (target: unknown) => target === globalThis,
  });
  vi.stubGlobal("ServiceWorkerGlobalScope", scope);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

test("a page can record its notification events but cannot append worker events", async () => {
  vi.stubGlobal("document", {});
  const db = tab(freshFactory());
  try {
    const diagnostics = new WorkerDiagnostics(db);
    const attempt = crypto.randomUUID();
    // @ts-expect-error Page writers cannot record worker milestones.
    diagnostics.record("claim", attempt);
    // @ts-expect-error Page writers cannot record worker notification events.
    diagnostics.local("notice-approval", { attempt });
    const workerMode = new WorkerDiagnostics(db, "worker");
    workerMode.record("claim", attempt);
    workerMode.local("job-fence-rejected", { attempt });
    diagnostics.local("click-page-received", { attempt });
    diagnostics.local("approval-message-ignored", { attempt });
    await diagnostics.persist();
    await workerMode.persist();
    expect((await diagnostics.read()).map(({ event }) => event)).toEqual([
      "click-page-received",
      "approval-message-ignored",
    ]);
  } finally {
    db.close();
  }
});

test("the ring stores only timestamps, fixed event names and random attempt IDs", async () => {
  const factory = freshFactory();
  const sw = tab(factory);
  const page = tab(factory);
  try {
    const logger = new WorkerDiagnostics(sw, "worker");
    const sentinel = "test-only secret marker";
    const record = logger.record.bind(logger);
    Reflect.apply(record, logger, [sentinel, crypto.randomUUID()]);
    Reflect.apply(record, logger, ["push", sentinel]);
    await logger.persist();
    const viewer = new WorkerDiagnostics(page);
    expect(await viewer.read()).toEqual([]);
    const old = crypto.randomUUID();
    logger.record("push", old);
    const attempt = crypto.randomUUID();
    for (let i = 0; i < DIAGNOSTIC_LIMIT; i += 1) {
      Reflect.apply(record, logger, [
        "ask",
        attempt,
        { share: sentinel, key: sentinel, decision: sentinel },
      ]);
    }
    await logger.persist();
    const rows = await viewer.read();
    expect(rows).toHaveLength(DIAGNOSTIC_LIMIT);
    expect(rows.map(({ event, attempt: id }) => [event, id])).toEqual(
      Array.from({ length: DIAGNOSTIC_LIMIT }, () => ["ask", attempt]),
    );
    expect(new Set(rows.flatMap((row) => Object.keys(row)))).toEqual(
      new Set(["at", "attempt", "event"]),
    );
    expect(typeof rows[0]?.at).toBe("number");
    expect(JSON.stringify(rows)).not.toContain(sentinel);
  } finally {
    sw.close();
    page.close();
  }
});

test("repeated renewals keep the earlier milestones and occupy one row per attempt", async () => {
  const connection = tab(freshFactory());
  try {
    const logger = new WorkerDiagnostics(connection, "worker");
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    logger.record("push", first);
    logger.record("claim", first);
    logger.record("ask", first);
    logger.record("lease-renew", first);
    logger.record("lease-renew", second);
    for (let i = 0; i < DIAGNOSTIC_LIMIT; i += 1) logger.record("lease-renew", first);
    await logger.persist();
    expect(await logger.read()).toMatchObject([
      { event: "push", attempt: first },
      { event: "claim", attempt: first },
      { event: "ask", attempt: first },
      { event: "lease-renew", attempt: first, count: DIAGNOSTIC_LIMIT + 1 },
      { event: "lease-renew", attempt: second, count: 1 },
    ]);
  } finally {
    connection.close();
  }
});

test("local rows preserve the push receipt time and allow a job ID without copying input fields", async () => {
  const connection = tab(freshFactory());
  try {
    const logger = new WorkerDiagnostics(connection, "worker");
    const job = "a".repeat(64);
    const attempt = crypto.randomUUID();
    const at = 23;
    const record = logger.local.bind(logger);
    Reflect.apply(record, logger, ["push-received", { at, job, attempt, secret: "omit me" }]);
    Reflect.apply(record, logger, ["unrecognized event", { at, job, attempt }]);
    logger.local("claim", { job: "invalid ID", attempt, at });
    await logger.persist();
    expect(await logger.read()).toEqual([
      { event: "push-received", at, job, attempt },
      { event: "claim", at, attempt },
    ]);
  } finally {
    connection.close();
  }
});

const pageProbeEvents = [
  "probe-reserved",
  "probe-showing",
  "probe-shown",
  "probe-show-failed",
  "probe-close",
  "probe-close-missing",
  "probe-close-failed",
  "probe-count-shown",
  "probe-count-closed",
  "probe-count-end",
  "probe-landed",
] as const;
const workerProbeEvents = [
  "probe-received",
  "probe-declarative-native",
  "probe-declarative-json",
  "probe-declarative-fallback",
] as const;

async function written(probeBuild: boolean, realm: "page" | "worker", attempt: string) {
  vi.stubGlobal("RIME_NOTIFICATION_PROBE", probeBuild);
  if (realm === "page") vi.stubGlobal("document", {});
  const db = tab(freshFactory());
  try {
    const diagnostics =
      realm === "page" ? new WorkerDiagnostics(db) : new WorkerDiagnostics(db, "worker");
    const local = diagnostics.local.bind(diagnostics);
    // The page type admits only its own probe events, so the SW-only names are passed untyped.
    for (const event of [...pageProbeEvents, ...workerProbeEvents, "click-page-received"])
      Reflect.apply(local, diagnostics, [event, { at: 7, attempt, probeVariant: "v0" }]);
    await diagnostics.persist();
    return await diagnostics.read();
  } finally {
    db.close();
  }
}

test.each([
  {
    build: "default",
    probeBuild: false,
    realm: "page",
    expected: ["click-page-received"],
    details: {},
  },
  {
    build: "default",
    probeBuild: false,
    realm: "worker",
    expected: ["click-page-received"],
    details: {},
  },
  {
    build: "probe",
    probeBuild: true,
    realm: "page",
    expected: [...pageProbeEvents, "click-page-received"],
    details: { probeVariant: "v0" },
  },
  {
    build: "probe",
    probeBuild: true,
    realm: "worker",
    expected: [...pageProbeEvents, ...workerProbeEvents, "click-page-received"],
    details: { probeVariant: "v0" },
  },
] as const)("the $build build lets the $realm record $expected.length events", async (row) => {
  const attempt = crypto.randomUUID();
  const diagnostics = await written(row.probeBuild, row.realm, attempt);
  expect(diagnostics).toStrictEqual(
    row.expected.map((event) => ({
      event,
      at: 7,
      attempt,
      ...row.details,
    })),
  );
});

test("a probe-build page still cannot record worker or SW-only probe events", async () => {
  vi.stubGlobal("RIME_NOTIFICATION_PROBE", true);
  vi.stubGlobal("document", {});
  const db = tab(freshFactory());
  try {
    const diagnostics = new WorkerDiagnostics(db);
    const attempt = crypto.randomUUID();
    // @ts-expect-error Only the SW records the declarative probe outcome.
    diagnostics.local("probe-declarative-fallback", { attempt });
    // @ts-expect-error Page writers cannot record worker notification events.
    diagnostics.local("notice-approval", { attempt });
    diagnostics.local("probe-landed", { attempt, probeVariant: "v6" });
    await diagnostics.persist();
    expect(await diagnostics.read()).toMatchObject([
      { event: "probe-landed", attempt, probeVariant: "v6" },
    ]);
  } finally {
    db.close();
  }
});

test("rows with an unsafe or negative time are dropped in either build", async () => {
  for (const probeBuild of [false, true]) {
    vi.stubGlobal("RIME_NOTIFICATION_PROBE", probeBuild);
    const db = tab(freshFactory());
    try {
      const logger = new WorkerDiagnostics(db, "worker");
      const attempt = crypto.randomUUID();
      // oxlint-disable-next-line eslint/no-loss-of-precision -- an unsafe integer on purpose
      for (const at of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN])
        logger.local("push-received", { attempt, at });
      logger.local("probe-received", { attempt, at: -1 });
      logger.local("push-received", { attempt, at: 7 });
      // oxlint-disable-next-line eslint/no-await-in-loop -- each build state is checked in turn
      await logger.persist();
      // oxlint-disable-next-line eslint/no-await-in-loop -- each build state is checked in turn
      expect(await logger.read()).toEqual([{ event: "push-received", attempt, at: 7 }]);
    } finally {
      db.close();
    }
  }
});

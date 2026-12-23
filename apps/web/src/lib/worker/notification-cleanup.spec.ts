/* oxlint-disable eslint/max-lines -- the notification and rollback fixtures share one Cache and OS */
import { afterEach, expect, it, vi } from "vite-plus/test";
import { EventScopes } from "./event-scope.ts";
import { NotificationCleanup } from "./notification-cleanup.ts";
import { jobNotice, newVersionNotice, updateNotice, UPDATE_TAG } from "./notice.ts";

const spec = jobNotice("a".repeat(64), "b".repeat(64), 2000, false);
const tag = spec.options.tag ?? "";

// oxlint-disable-next-line eslint/max-lines-per-function -- registration and Cache share an isolated notification fixture
function fixture(closeByTag = false) {
  const displayed = new Map<string, Pick<Notification, "data" | "tag" | "close">>();
  const closed: unknown[] = [];
  const journal = new Map<string, Response>();
  const cache = {
    keys: () => Promise.resolve([...journal.keys()].map((url) => new Request(url))),
    match: (url: string) => Promise.resolve(journal.get(url)?.clone()),
    put: vi.fn<(url: string, response: Response) => Promise<void>>((url, response) => {
      journal.set(url, response);
      return Promise.resolve();
    }),
    delete: (url: string) => Promise.resolve(journal.delete(url)),
  };
  const optionsShown: NotificationOptions[] = [];
  const registration = {
    getNotifications: vi.fn<
      ConstructorParameters<typeof NotificationCleanup>[0]["getNotifications"]
    >((filter) =>
      Promise.resolve(
        [...displayed.values()].filter(
          (notification) => !filter || filter.tag === notification.tag,
        ),
      ),
    ),
    showNotification: (_title: string, options?: NotificationOptions) => {
      if (options !== undefined) optionsShown.push(options);
      const data: unknown = options?.data;
      const notification = {
        tag: options?.tag ?? "",
        data,
        close: () => {
          closed.push(data);
          if (closeByTag || displayed.get(notification.tag) === notification)
            displayed.delete(notification.tag);
        },
      };
      displayed.set(notification.tag, notification);
      return Promise.resolve();
    },
  };
  const make = (scheduleCleanup = false) =>
    new NotificationCleanup(
      registration,
      {
        has: () => Promise.resolve(journal.size > 0),
        open: () => Promise.resolve(cache),
      },
      "https://rime.example",
      scheduleCleanup,
    );
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  return {
    make,
    closed,
    journal,
    optionsShown,
    registration,
    cache,
    current: () => displayed.get(tag),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

it("uses a fragment for the legacy approval and the origin root for general notifications", async () => {
  const { make, optionsShown } = fixture();
  const account = "a".repeat(64);
  const job = "b".repeat(64);
  const worker = make();
  await worker.show(jobNotice(account, job, 2000, true));
  await worker.show(jobNotice(account, job, 2000, false));
  await worker.show(updateNotice());
  const params = `account=${account}&job=${job}&deadline=2000`;
  expect(optionsShown).toMatchObject([
    { navigate: `https://rime.example/#approve&${params}`, data: { url: `/confirm?${params}` } },
    { navigate: "https://rime.example/", data: { url: `/confirm?${params}` } },
    { navigate: "https://rime.example/", data: { url: "/" } },
  ]);
});

it("keeps the notification visible, then cleans the recorded instance on the next eligible event after a worker restart", async () => {
  const env = fixture();
  const worker = env.make();
  await worker.show(spec, "first");
  await worker.close(tag, "first");
  const restarted = env.make();
  vi.setSystemTime(31_000);
  await restarted.collect();
  expect(env.current()).toBeDefined();
  expect(env.closed).toEqual([]);
  vi.setSystemTime(32_000);
  await restarted.collect();
  expect(env.closed).toMatchObject([{ instance: "first" }]);
  expect(env.current()).toBeUndefined();
});

it("does not close a replacement with the same tag on redelivery or late cleanup", async () => {
  const env = fixture();
  const worker = env.make();
  await worker.show(spec, "old");
  await worker.close(tag, "old");
  vi.setSystemTime(31_000);
  await worker.show(spec, "redelivered");
  await worker.close(tag, "old");
  vi.setSystemTime(200_000);
  await worker.collect();
  expect(env.closed).toEqual([]);
  expect(env.current()?.data).toMatchObject({ instance: "redelivered" });
  expect(env.journal.size).toBe(0);
});

it("remembers an ask notice whose display is still pending when the job finishes", async () => {
  const env = fixture();
  const worker = env.make();
  await worker.close(tag, "late-ask");
  await worker.collect();
  vi.setSystemTime(2_000);
  await worker.show(spec, "late-ask");
  vi.setSystemTime(33_000);
  await worker.collect();
  expect(env.closed).toMatchObject([{ instance: "late-ask" }]);
});

it("close scopes cleanup to the individual and closeAccount scopes it to the account", async () => {
  const env = fixture();
  const worker = env.make();
  const account = "a".repeat(64);
  await worker.show(spec, "current");
  await worker.show(jobNotice(account, "c".repeat(64), 2000, false), "other-job");
  await worker.show(jobNotice("d".repeat(64), "b".repeat(64), 2000, false), "other-account");
  vi.setSystemTime(32_000);
  await worker.close(tag, "current");
  expect(env.closed).toMatchObject([{ instance: "current" }]);
  await worker.closeAccount(account);
  expect(env.closed).toMatchObject([{ instance: "current" }, { instance: "other-job" }]);
});

it.each([
  { enabled: false, count: 0, closed: [] },
  { enabled: true, count: 1, closed: [{ instance: "scheduled" }] },
])(
  "schedules the 31-second cleanup only when enabled ($enabled)",
  async ({ enabled, count, closed }) => {
    const env = fixture();
    const worker = env.make(enabled);
    await worker.show(spec, "scheduled");
    await worker.close(tag, "scheduled");
    expect(vi.getTimerCount()).toBe(count);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(env.closed).toMatchObject(closed);
  },
);

it("retries a scheduled sweep when an automatic-off push was displayed after reserving cleanup", async () => {
  const env = fixture();
  const worker = env.make(true);
  await worker.reserve("automatic-off");
  await vi.advanceTimersByTimeAsync(500);
  await worker.show(spec, "automatic-off");
  await vi.advanceTimersByTimeAsync(30_500);
  expect(env.current()?.data).toMatchObject({ instance: "automatic-off" });
  await vi.advanceTimersByTimeAsync(500);
  expect(env.closed).toMatchObject([{ instance: "automatic-off" }]);
  expect(env.current()).toBeUndefined();
});

/* oxlint-disable vitest/no-conditional-in-test -- route variants share the same physical race and outcome */
it.each(["close", "dismiss", "closeAccount", "collect"] as const)(
  "%s preserves an approval replacing a listed instance in the same worker",
  async (route) => {
    const env = fixture(true);
    const worker = env.make();
    await worker.show(spec, "listed");
    await worker.reserve("listed");
    const [listed] = await worker.current(tag);
    if (listed === undefined) throw new Error("missing seeded notification");
    vi.setSystemTime(32_000);
    const approval = jobNotice("a".repeat(64), "b".repeat(64), 2000, true);
    const lookup = env.registration.getNotifications.getMockImplementation();
    // oxlint-disable-next-line vitest/no-conditional-in-test -- fixture invariant
    if (lookup === undefined) throw new Error("missing notification rig");
    let replacement: Promise<void> | undefined;
    env.registration.getNotifications.mockImplementationOnce((filter) => {
      const snapshot = lookup(filter);
      replacement = worker.show(approval, "approval");
      return snapshot;
    });
    switch (route) {
      case "close":
        await worker.close(tag, "listed");
        break;
      case "dismiss":
        await worker.show(approval, "approval");
        await worker.dismiss(listed);
        break;
      case "closeAccount":
        await worker.closeAccount("a".repeat(64));
        break;
      case "collect":
        await worker.collect();
        break;
    }
    await replacement;
    expect(env.current()?.data).toMatchObject({ instance: "approval" });
  },
);
/* oxlint-enable vitest/no-conditional-in-test */

it("C8 defers close behind a pending request without holding the tag queue", async () => {
  const env = fixture(true);
  const worker = env.make();
  await worker.show(spec, "old");
  vi.setSystemTime(32_000);
  const issued = Promise.withResolvers<void>();
  const platform = vi.spyOn(env.registration, "showNotification");
  platform.mockImplementationOnce(() => {
    issued.resolve();
    return Promise.withResolvers<void>().promise;
  });
  void worker.show(spec, "pending");
  await issued.promise;
  vi.setSystemTime(151_999);
  await worker.close(tag, "old");
  expect(env.current()?.data).toMatchObject({ instance: "old" });
  vi.setSystemTime(152_000);
  await worker.close(tag, "old");
  expect(env.current()).toBeUndefined();
  await worker.show(spec, "next");
  expect(env.current()?.data).toMatchObject({ instance: "next" });
});

const oldJobKey = `https://rime.example/.rime-notification-cleanup/job/${encodeURIComponent(tag)}`;
const keepSnapshotMs = 48 * 60 * 60 * 1000;
const legacySnapshot = (body: unknown) =>
  new Response(JSON.stringify(body), {
    headers: { "x-rime-keep-until": String(Date.now() + keepSnapshotMs) },
  });

// The rollback writer rebuilds visible/pending from its old readJob shape.
async function rollbackObserve(journal: Map<string, Response>, visible: string[]) {
  const data: unknown = await journal.get(oldJobKey)?.clone().json();
  if (
    typeof data !== "object" ||
    data === null ||
    !("visible" in data) ||
    !Array.isArray(data.visible) ||
    !data.visible.every((entry) => typeof entry === "string") ||
    ("pending" in data && typeof data.pending !== "string")
  )
    throw new Error("Invalid job notification snapshot");
  const pending = "pending" in data ? data.pending : undefined;
  journal.set(
    oldJobKey,
    legacySnapshot({ visible, ...(pending === undefined ? {} : { pending }) }),
  );
}

it.each([
  { old: ["visible"], available: true },
  { old: { visible: ["visible"] }, available: true },
  { old: { visible: ["visible"], pending: "legacy" }, available: false },
])(
  "reads the rollback snapshot $old and expires its pending without losing visible IDs",
  async ({ old, available }) => {
    const env = fixture();
    env.journal.set(oldJobKey, legacySnapshot(old));
    const worker = env.make();
    await worker.show(spec, "visible");
    expect(await worker.knownJobInstances(tag)).toEqual(["visible"]);
    const listed = await worker.current(tag);
    expect(await worker.observeJob(tag, listed)).toBe(available);
    vi.setSystemTime(121_000);
    expect(await env.make().observeJob(tag, listed)).toBe(true);
    expect(await env.make().knownJobInstances(tag)).toEqual(["visible"]);
  },
);

it("K3a admits two generations and callbacks and rollback only touch their own marks", async () => {
  const env = fixture(true);
  const first = env.make();
  const second = env.make();
  await first.observeJob(tag, []);
  const reservations = await Promise.all([
    first.beginJobDisplay(tag, "first"),
    second.beginJobDisplay(tag, "second"),
  ]);
  expect(reservations).toEqual([true, true]);
  await first.show(spec, "first");
  await second.show(spec, "second");
  expect(await first.current(tag)).toHaveLength(1);
  await rollbackObserve(env.journal, ["visible"]);
  const restarted = env.make();
  await restarted.collect();
  expect(await restarted.knownJobInstances(tag)).toEqual(["visible"]);
  await first.finishJobDisplay(tag, "first", false);
  vi.setSystemTime(120_999);
  expect(await restarted.beginJobDisplay(tag, "next")).toBe(false);
  vi.setSystemTime(121_000);
  expect(await restarted.beginJobDisplay(tag, "next")).toBe(true);
  await second.finishJobDisplay(tag, "second", true);
  expect(await restarted.knownJobInstances(tag)).toEqual(["visible"]);
  expect(await first.beginJobDisplay(tag, "another")).toBe(false);
});

it("K3b can still close the replacement across independent generations", async () => {
  const env = fixture(true);
  const old = env.make();
  const newer = env.make();
  await old.show(spec, "listed");
  vi.setSystemTime(32_000);
  const lookup = env.registration.getNotifications.getMockImplementation();
  // oxlint-disable-next-line vitest/no-conditional-in-test -- fixture invariant
  if (lookup === undefined) throw new Error("missing notification rig");
  env.registration.getNotifications.mockImplementationOnce(async (filter) => {
    const snapshot = await lookup(filter);
    await newer.show(spec, "replacement");
    return snapshot;
  });
  await old.close(tag, "listed");
  expect(await newer.current(tag)).toEqual([]);
});

it.each(["reject", "hang"])("still issues U when reservation will %s", async (failure) => {
  const env = fixture();
  env.cache.put.mockImplementationOnce(() =>
    // oxlint-disable-next-line vitest/no-conditional-in-test -- select the injected Cache behavior
    failure === "reject"
      ? Promise.reject(new Error("Cache rejected reservation"))
      : Promise.withResolvers<void>().promise,
  );
  const worker = env.make(true);
  await worker.show(updateNotice(), "temporary", { reason: "common", temporary: true });
  expect(await worker.current()).toMatchObject([{ data: { instance: "temporary" } }]);
  vi.setSystemTime(30_000);
  await worker.collect();
  expect(await worker.current()).toHaveLength(1);
  // The app opens minutes later, when the reservation has expired too: one sweep is enough.
  vi.setSystemTime(150_000);
  await worker.collect();
  expect(await worker.current()).toEqual([]);
});

it("C8 protects the new notice when the OS settles after capturing the close snapshot", async () => {
  const env = fixture(true);
  const worker = env.make();
  await worker.show(spec, "old");
  vi.setSystemTime(32_000);
  const issued = Promise.withResolvers<void>();
  const settle = Promise.withResolvers<void>();
  const platform = vi.spyOn(env.registration, "showNotification");
  const show = env.registration.showNotification.bind(env.registration);
  const lookup = env.registration.getNotifications.getMockImplementation();
  // oxlint-disable-next-line vitest/no-conditional-in-test -- fixture invariant
  if (lookup === undefined) throw new Error("missing notification rig");
  platform.mockImplementationOnce(async (title, options) => {
    issued.resolve();
    await settle.promise;
    await show(title, options);
  });
  const replacement = worker.show(spec, "new");
  await issued.promise;
  env.registration.getNotifications.mockImplementationOnce(async (filter) => {
    const snapshot = await lookup(filter);
    settle.resolve();
    await replacement;
    return snapshot;
  });
  await worker.close(tag, "old");
  expect(env.current()?.data).toMatchObject({ instance: "new" });
});

it("G1: issuing U during a shared close lookup invalidates the captured list", async () => {
  const env = fixture(true);
  const worker = env.make();
  await worker.show(updateNotice(), "old-common");
  await worker.reserve("old-common");
  vi.setSystemTime(32_000);
  const lookup = env.registration.getNotifications.getMockImplementation();
  // oxlint-disable-next-line vitest/no-conditional-in-test -- fixture invariant
  if (lookup === undefined) throw new Error("missing notification rig");
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  env.registration.getNotifications.mockImplementation(async (filter) => {
    const snapshot = await lookup(filter);
    // oxlint-disable-next-line vitest/no-conditional-in-test -- pause only the tag-scoped lookup
    if (filter?.tag === UPDATE_TAG) {
      started.resolve();
      await release.promise;
    }
    return snapshot;
  });

  const sweeping = Promise.all(Array.from({ length: 7 }, () => worker.collect()));
  await started.promise;
  const observation = { settled: false };
  const showing = (async () => {
    await worker.show(updateNotice(), "new-common");
    observation.settled = true;
  })();
  await vi.advanceTimersByTimeAsync(0);
  const settledBeforeLookup = observation.settled;
  release.resolve();
  await Promise.all([sweeping, showing]);

  expect(settledBeforeLookup).toBe(true);
  expect(
    env.registration.getNotifications.mock.calls.filter(([filter]) => filter?.tag === UPDATE_TAG),
  ).toHaveLength(1);
  expect(env.closed).toEqual([]);
  expect(await worker.current(UPDATE_TAG)).toMatchObject([{ data: { instance: "new-common" } }]);
});

it.each(["timeout", "rejection"] as const)(
  "L2: a revocation lookup with $0 leaves account cleanup for the next worker",
  async (failure) => {
    const env = fixture(true);
    const worker = env.make();
    await worker.show(jobNotice("a".repeat(64), "b".repeat(64), 2000, true), "revoked");
    await worker.show(jobNotice("d".repeat(64), "b".repeat(64), 2000, true), "other-account");
    vi.setSystemTime(32_000);
    const lookup = env.registration.getNotifications.getMockImplementation();
    // oxlint-disable-next-line vitest/no-conditional-in-test -- fixture invariant
    if (lookup === undefined) throw new Error("missing notification rig");
    env.registration.getNotifications.mockImplementationOnce(async (filter) => {
      // oxlint-disable-next-line vitest/no-conditional-in-test -- select the injected lookup failure
      if (failure === "rejection") throw new Error("lookup unavailable");
      const snapshot = await lookup(filter);
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 300);
      });
      return snapshot;
    });
    const revoke = worker.closeAccount("a".repeat(64));
    await vi.advanceTimersByTimeAsync(250);
    await revoke;
    expect(env.closed).toEqual([]);
    await vi.advanceTimersByTimeAsync(50);
    const newNotice = jobNotice("a".repeat(64), "c".repeat(64), 2000, true);
    await worker.show(newNotice, "registered-again");
    vi.setSystemTime(64_000);

    const restarted = env.make();
    await restarted.collect();

    expect(env.closed).toMatchObject([{ instance: "revoked" }]);
    expect(await restarted.current()).toMatchObject([
      { data: { instance: "other-account" } },
      { data: { instance: "registered-again" } },
    ]);
  },
);

/** An unrelated short SW event in flight while the timer fires (`open`), or none. */
function shortEvent(scopes: EventScopes, open: boolean): { close(): void } {
  if (!open) return { close: () => {} };
  return scopes.open({ waitUntil: () => {} }, "message");
}

it.each([false, true])(
  "B1 (t443): the sweep timer never closes a job notice whose close would resume the job (a short event in flight: %s)",
  async (eventInFlight) => {
    const env = fixture();
    const slot = vi.fn<(jobTag: string) => Promise<void>>(() => Promise.resolve());
    const worker = new NotificationCleanup(
      env.registration,
      { has: () => Promise.resolve(env.journal.size > 0), open: () => Promise.resolve(env.cache) },
      "https://rime.example",
      true,
      undefined,
      slot,
    );
    await worker.show(spec, "old");
    const shown = await env.registration.getNotifications({ tag });
    expect(await worker.observeJob(tag, shown)).toBe(true);
    // Too young to close: the close leaves a cleanup mark and schedules the 31 s sweep.
    await worker.close(tag, "old");
    expect(env.closed).toEqual([]);
    // The real sweep timer fires, possibly while an unrelated short event (a page's tick) is in flight: that event
    // may end before the timer's work, so it never holds a resume.
    const scopes = new EventScopes({
      run: "run",
      diagnostics: { local: () => {}, persist: () => Promise.resolve() },
      database: "rime",
    });
    const tick = shortEvent(scopes, eventInFlight);
    await vi.advanceTimersByTimeAsync(31_000);
    tick.close();
    expect(slot).not.toHaveBeenCalled();
    expect(env.closed).toEqual([]);

    // The next event's sweep does it (inside the event).
    await worker.collect();
    expect(slot.mock.calls.map(([jobTag]) => jobTag)).toEqual([tag]);
    expect(env.closed).toMatchObject([{ instance: "old" }]);
  },
);

// t450 (t449 M11): a revocation close resumes the job too, so the sweep timer leaves it to the next event.
it("B1 (t443): the sweep timer leaves an account revocation, whose closes resume jobs, to the next event", async () => {
  const env = fixture(true);
  const slot = vi.fn<(jobTag: string) => Promise<void>>(() => Promise.resolve());
  const worker = new NotificationCleanup(
    env.registration,
    { has: () => Promise.resolve(env.journal.size > 0), open: () => Promise.resolve(env.cache) },
    "https://rime.example",
    true,
    undefined,
    slot,
  );
  await worker.show(jobNotice("a".repeat(64), "b".repeat(64), 2000, true), "revoked");
  expect(await worker.observeJob(tag, await env.registration.getNotifications({ tag }))).toBe(true);
  // The lookup fails: the revocation is left as a mark, and the 31 s sweep is scheduled.
  env.registration.getNotifications.mockRejectedValueOnce(new Error("lookup unavailable"));
  await worker.closeAccount("a".repeat(64));
  await vi.advanceTimersByTimeAsync(31_000);
  expect(slot).not.toHaveBeenCalled();
  expect(env.closed).toEqual([]);

  // The next event's sweep does it (inside the event).
  await worker.collect();
  expect(slot.mock.calls.map(([jobTag]) => jobTag)).toEqual([tag]);
  expect(env.closed).toMatchObject([{ instance: "revoked" }]);
});

it("keeps the notice of a new version until a worker with other rules runs, and remembers it was shown", async () => {
  const env = fixture();
  const notice = newVersionNotice();
  const reason = { reason: "new-version" } as const;
  expect(await env.make().toldNewVersion()).toBe(false);
  await env.make().show(notice, "old-worker", reason);
  await env.make().markNewVersionTold();
  vi.setSystemTime(60_000);
  await env.make().collect();
  expect(env.closed).toEqual([]);
  expect(await env.make().toldNewVersion()).toBe(true);

  // What an installed older version left behind: its notice names the rules of that version.
  const data = { url: "/", rules: "ab".repeat(32) };
  await env.make().show({ ...notice, options: { ...notice.options, data } }, "opened", reason);
  vi.setSystemTime(120_000);
  await env.make().collect();
  expect(env.closed).toMatchObject([{ instance: "opened" }]);
});

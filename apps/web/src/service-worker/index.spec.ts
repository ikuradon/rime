/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, typescript/no-unsafe-type-assertion, typescript/no-unsafe-assignment -- 試験の差し替え（fake）と、describe の長さ */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { CLEANUP_NOTIFICATIONS } from "../lib/worker/notification-cleanup.ts";
import { jobTag, NOTICE_UPDATE, UPDATE_TAG } from "../lib/worker/notice.ts";
import { rawCommit, freshFactory } from "../lib/storage/test-support.ts";
import { rememberAnchorProbe } from "../lib/storage/index.ts";
import { Connection } from "../lib/storage/connection.ts";
import { STORES } from "../lib/storage/schema.ts";
import { recordCleanup } from "../lib/storage/notification-mailbox.ts";
import { WorkerDiagnostics } from "../lib/worker/diagnostics.ts";

// 実際の SW の配線（service-worker/index.ts）を、SW のグローバルを差し替えて試験する。
const accountId = "aa".repeat(32);
const jobId = "bb".repeat(32);
const probe = {
  type: "notification_probe",
  variant: "v0",
  reservation_id: "b5529ad7-c06f-46c8-8db4-3f4779c1321c",
};

type Listener = (event: unknown) => void;
const listeners = new Map<string, Listener>();
const shown: { title: string; options: NotificationOptions }[] = [];
const hasCache = vi.fn<(name: string) => Promise<boolean>>(() => Promise.resolve(false));
const getNotifications =
  vi.fn<
    (
      filter?: GetNotificationOptions,
    ) => Promise<readonly (Pick<Notification, "tag" | "close"> & { data?: unknown })[]>
  >();
const channels = new Map<string, { posted: unknown[]; listener?: Listener }>();
const opened: string[] = [];
const focused: string[] = [];
let permission = true;
let windows: string[] = [];
let opener: () => Promise<unknown> = () => Promise.resolve(null);
const openShared = vi.fn<() => Promise<null>>(() => Promise.resolve(null));
const revoke = vi.fn<() => Promise<boolean>>(() => Promise.resolve(false));

vi.mock("../lib/worker/session.ts", () => ({
  openWorkerSession: () => () => opener(),
}));
vi.mock("../lib/worker/session-runtime.ts", () => ({
  useWorkerConnection: () => {},
  runtime: () => Promise.resolve({}),
  syncClock: () => () => Promise.resolve(true),
}));
vi.mock("../lib/worker/revoked.ts", () => ({ revokeCurrent: () => revoke() }));
vi.mock("../lib/worker/shared-session.ts", () => ({
  openSharedSession: () => openShared,
}));

class FakeChannel {
  constructor(readonly name: string) {
    channels.set(name, channels.get(name) ?? { posted: [] });
  }
  postMessage(message: unknown): void {
    channels.get(this.name)?.posted.push(message);
  }
  addEventListener(_type: string, listener: Listener): void {
    const entry = channels.get(this.name);
    if (entry) entry.listener = listener;
  }
}

/** B1: a test can slow down one Cache Storage read of the notification journal. */
let matchDelay: (url: string) => Promise<void> = () => Promise.resolve();

/** Delay the first journal read whose URL ends with `suffix` by `ms`, and tell when it started and settled. */
function delayFirst(suffix: string, ms: number): { started?: number; settled?: number } {
  const times: { started?: number; settled?: number } = {};
  matchDelay = async (url) => {
    if (times.started !== undefined || !url.endsWith(suffix)) return;
    times.started = Date.now();
    await new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
    times.settled = Date.now();
  };
  return times;
}

/** The databases of the ring writes (readwrites on `worker_diagnostics`) started from now on. */
function spyRingWrites(): string[] {
  const writes: string[] = [];
  // oxlint-disable-next-line typescript/unbound-method -- rebound to the intercepted database
  const original = IDBDatabase.prototype.transaction;
  vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementation(function (
    this: IDBDatabase,
    stores,
    mode,
    options,
  ) {
    const names = typeof stores === "string" ? [stores] : [...stores];
    if (mode === "readwrite" && names.includes(STORES.workerDiagnostics)) writes.push(this.name);
    return original.call(this, stores, mode, options);
  });
  return writes;
}

/** 試験が self から消す機能（なければ全部そろっている）。 */
let removed: Record<string, unknown> = {};

function install(): void {
  const scope = Object.defineProperty(function SimulatedServiceWorker() {}, Symbol.hasInstance, {
    value: (target: unknown) => target === globalThis,
  });
  vi.stubGlobal("ServiceWorkerGlobalScope", scope);
  const cached = new Map<string, Response>();
  vi.stubGlobal("indexedDB", freshFactory());
  vi.stubGlobal("BroadcastChannel", FakeChannel);
  vi.stubGlobal("navigator", {
    locks: {
      request: (_name: string, _options: unknown, callback: (lock: object | null) => unknown) =>
        callback({}),
    },
  });
  vi.stubGlobal("self", {
    Promise,
    AbortSignal,
    Array,
    String,
    structuredClone,
    WebAssembly,
    crypto,
    indexedDB: globalThis.indexedDB,
    BroadcastChannel: FakeChannel,
    navigator: globalThis.navigator,
    Notification: { prototype: { navigate: "" } },
    ...removed,
    location: { origin: "https://rime.example", href: "https://rime.example/sw.js" },
    addEventListener: (type: string, listener: Listener) => void listeners.set(type, listener),
    skipWaiting: () => Promise.resolve(),
    caches: {
      has: hasCache,
      open: () =>
        Promise.resolve({
          keys: () => Promise.resolve([...cached.keys()].map((url) => new Request(url))),
          match: async (url: string) => {
            await matchDelay(url);
            return cached.get(url)?.clone();
          },
          put: (url: string, response: Response) => {
            cached.set(url, response);
            return Promise.resolve();
          },
          delete: (url: string) => Promise.resolve(cached.delete(url)),
        }),
    },
    clients: {
      claim: () => Promise.resolve(),
      matchAll: () =>
        Promise.resolve(
          windows.map((url) => ({
            url,
            focus: () => {
              focused.push(url);
              return Promise.resolve();
            },
            postMessage: () => {},
          })),
        ),
      openWindow: (url: string) => {
        opened.push(url);
        return Promise.resolve();
      },
    },
    registration: {
      getNotifications,
      showNotification: (title: string, options: NotificationOptions) => {
        if (!permission) return Promise.reject(new TypeError("permission denied"));
        shown.push({ title, options });
        return Promise.resolve();
      },
    },
  });
}

/** waitUntil に渡された Promise を集める。 */
function dispatch(type: string, event: Record<string, unknown>): Promise<unknown>[] {
  const waits: Promise<unknown>[] = [];
  listeners.get(type)?.({
    ...event,
    waitUntil: (promise: Promise<unknown>) => void waits.push(promise),
  });
  return waits;
}

const pushEvent = (data: unknown) => ({ data: { json: () => data } });

/** The ring without the rows every SW event adds (`sw-event-start`/`sw-event-end`, B1). */
async function ring(db = new Connection()) {
  return (await new WorkerDiagnostics(db).read()).filter(
    ({ event }) => event !== "sw-event-start" && event !== "sw-event-end",
  );
}

beforeEach(async () => {
  listeners.clear();
  shown.length = 0;
  hasCache.mockClear();
  getNotifications.mockReset().mockResolvedValue([]);
  channels.clear();
  opened.length = 0;
  focused.length = 0;
  permission = true;
  windows = [];
  opener = () => Promise.resolve(null);
  openShared.mockClear();
  removed = {};
  matchDelay = () => Promise.resolve();
  vi.resetModules();
  install();
  await import("./index.ts");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("service worker wiring", () => {
  it("registers the lifecycle, push, cleanup message and notificationclick handlers", () => {
    expect([...listeners.keys()].toSorted()).toEqual([
      "activate",
      "fetch",
      "install",
      "message",
      "notificationclick",
      "push",
    ]);
  });

  it("shows a notice for a push even when nothing else is possible", async () => {
    vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "1");
    vi.resetModules();
    await import("./index.ts");
    await Promise.all(
      dispatch(
        "push",
        pushEvent({ type: "job", job_id: jobId, account_id: accountId, deadline: 9 }),
      ),
    );
    expect(shown).toHaveLength(1);
    expect(shown[0]?.options.tag).toBe(`rime-job:${accountId}:${jobId}`);
    expect(hasCache).toHaveBeenCalledOnce();
  });

  it.each(["1", "2"])(
    "shows the general notification for a probe in default builds (%s)",
    async (protocol) => {
      vi.stubEnv("VITE_RIME_JOB_PROTOCOL", protocol);
      vi.resetModules();
      await import("./index.ts");
      await Promise.all(dispatch("push", pushEvent(probe)));
      expect(shown).toHaveLength(1);
      expect(shown[0]?.options).toMatchObject({ tag: UPDATE_TAG, body: NOTICE_UPDATE });
      expect(await ring()).not.toContainEqual(
        expect.objectContaining({ attempt: probe.reservation_id }),
      );
    },
  );

  it("displays V0 with no options and correlates push, show and click after a restart", async () => {
    vi.stubGlobal("RIME_NOTIFICATION_PROBE", true);
    await Promise.all(dispatch("push", pushEvent(probe)));
    expect(shown).toEqual([
      {
        title: `Rime 試験通知 / v0 / ${probe.reservation_id}`,
        options: undefined,
      },
    ]);
    vi.resetModules();
    await import("./index.ts");
    const close = vi.fn<() => void>();
    await Promise.all(dispatch("notificationclick", { notification: { ...shown[0], close } }));
    expect(close).toHaveBeenCalledOnce();
    expect(opened).toEqual(["https://rime.example/diagnostics?tap=1"]);
    const records = await ring();
    const windowCounts = {
      attempt: probe.reservation_id,
      notice: "probe",
      controlled: 0,
      uncontrolled: 0,
    };
    expect(records).toContainEqual(
      expect.objectContaining({ event: "push-windows", ...windowCounts }),
    );
    expect(records).toContainEqual(
      expect.objectContaining({ event: "click-windows", ...windowCounts }),
    );
    const events = records.filter((row) => !["push-windows", "click-windows"].includes(row.event));
    expect(events.map((row) => row.event)).toEqual([
      "probe-received",
      "probe-showing",
      "probe-shown",
      "click",
      "click-clients",
      "click-open",
      "click-open-ok",
      "click-done",
    ]);
    expect(
      new Set(events.map(({ attempt, probeVariant }) => `${attempt}:${probeVariant}`)),
    ).toEqual(new Set([`${probe.reservation_id}:v0`]));
  });

  it.each([
    ["v6", () => Promise.resolve(), `/diagnostics?tap=1&variant=v6&probe=${probe.reservation_id}`],
    [
      "v6a",
      () => rememberAnchorProbe(new Connection(), probe.reservation_id),
      `/#probe=${probe.reservation_id}`,
    ],
  ] as const)("chooses %s for the delivered V6 reservation", async (variant, prepare, path) => {
    vi.stubGlobal("RIME_NOTIFICATION_PROBE", true);
    await prepare();
    await Promise.all(dispatch("push", pushEvent({ ...probe, variant: "v6" })));
    expect(shown).toEqual([
      {
        title: `Rime 試験通知 / ${variant} / ${probe.reservation_id}`,
        options: { navigate: "https://rime.example" + path },
      },
    ]);
    expect(await ring()).toContainEqual(
      expect.objectContaining({ event: "probe-received", probeVariant: variant }),
    );
  });

  const v7Title = `Rime 試験通知 / v7 / ${probe.reservation_id}`;
  const v7Navigate = `https://rime.example/diagnostics?tap=1&variant=v7&probe=${probe.reservation_id}`;
  const proposed = { title: v7Title, navigate: v7Navigate };
  const envelope = { web_push: 8030, notification: { ...proposed, mutable: true }, mutable: true };

  it.each([
    [{ notification: proposed }, "probe-declarative-native"],
    [pushEvent(envelope), "probe-declarative-json"],
  ] as const)("runs the V7 handler for a declarative push (%j)", async (event, source) => {
    vi.stubGlobal("RIME_NOTIFICATION_PROBE", true);
    await Promise.all(dispatch("push", event));
    expect(shown).toEqual([{ title: v7Title, options: { navigate: v7Navigate } }]);
    const records = await ring();
    expect(records).toContainEqual(
      expect.objectContaining({
        event: "push-windows",
        attempt: probe.reservation_id,
        notice: "probe",
        controlled: 0,
        uncontrolled: 0,
      }),
    );
    const probeRecords = records.filter((row) => row.event !== "push-windows");
    expect(probeRecords.map((row) => row.event)).toEqual([
      "probe-received",
      source,
      "probe-showing",
      "probe-shown",
    ]);
    expect(
      new Set(probeRecords.map(({ attempt, probeVariant }) => `${attempt}:${probeVariant}`)),
    ).toEqual(new Set([`${probe.reservation_id}:v7`]));
  });

  it.each(["1", "2"])(
    "keeps the standard push path in default builds when notification is populated (%s)",
    async (protocol) => {
      vi.stubEnv("VITE_RIME_JOB_PROTOCOL", protocol);
      vi.resetModules();
      await import("./index.ts");
      await Promise.all(
        dispatch("push", {
          ...pushEvent({ type: "enrollment", enrollment_id: jobId }),
          notification: proposed,
        }),
      );
      expect(channels.get("rime-account")?.posted).toEqual([{ type: "enrollment" }]);
      expect(shown).toHaveLength(1);
      expect(shown[0]?.options).toMatchObject({ body: NOTICE_UPDATE, tag: UPDATE_TAG });
      expect(shown[0]?.options).toHaveProperty("navigate", "https://rime.example/");
    },
  );

  it("records the declarative fallback in a probe build", async () => {
    vi.stubGlobal("RIME_NOTIFICATION_PROBE", true);
    await Promise.all(dispatch("push", { notification: { ...proposed, title: "unrecognized" } }));
    expect(shown).toEqual([
      {
        title: "Rime",
        options: {
          body: NOTICE_UPDATE,
          tag: UPDATE_TAG,
          data: { url: "/" },
          navigate: "https://rime.example/",
        },
      },
    ]);
    expect((await ring()).map(({ event }) => event)).toEqual(["probe-declarative-fallback"]);
  });

  it("records a V6 click on browsers that dispatch it without masking the direct navigation result", async () => {
    vi.stubGlobal("RIME_NOTIFICATION_PROBE", true);
    const title = `Rime 試験通知 / v6 / ${probe.reservation_id}`;
    await Promise.all(dispatch("notificationclick", { notification: { title, close: () => {} } }));
    expect(opened).toEqual([]);
    expect(await ring()).toEqual([
      expect.objectContaining({
        event: "click",
        attempt: probe.reservation_id,
        probeVariant: "v6",
      }),
      expect.objectContaining({
        event: "click-windows",
        attempt: probe.reservation_id,
        notice: "probe",
        controlled: 0,
        uncontrolled: 0,
      }),
    ]);
  });

  it("uses waitUntil to collect notifications for browser cleanup messages", async () => {
    vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "1");
    vi.resetModules();
    await import("./index.ts");
    expect(dispatch("message", { isTrusted: false, data: CLEANUP_NOTIFICATIONS })).toEqual([]);
    expect(dispatch("message", { isTrusted: true, data: "other" })).toEqual([]);
    const pending = dispatch("message", {
      isTrusted: true,
      source: null,
      data: CLEANUP_NOTIFICATIONS,
    });
    // The cleanup, and the end of the event's scope (B1).
    expect(pending).toHaveLength(2);
    await Promise.all(pending);
    expect(hasCache).toHaveBeenCalledOnce();
  });

  it("replays a recorded cleanup when a page asks, not on activation, without opening a job session", async () => {
    vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "2");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const db = new Connection();
    await rawCommit(db, [STORES.approvalMailbox], (tx) => {
      recordCleanup(tx, { account: accountId, job: jobId });
    });
    const tag = jobTag(accountId, jobId);
    const close = vi.fn<() => void>();
    getNotifications.mockResolvedValue([
      { tag, data: { instance: "old", shownAt: Date.now() - 31_000 }, close },
    ]);
    vi.resetModules();
    await import("./index.ts");
    // The page that the new worker has just taken over (`controllerchange`).
    const ask = () =>
      dispatch("message", { isTrusted: true, source: null, data: CLEANUP_NOTIFICATIONS });
    await Promise.all(dispatch("activate", {}));
    expect(getNotifications).not.toHaveBeenCalled();
    await Promise.all(ask());
    expect(close).toHaveBeenCalledOnce();
    expect(openShared).not.toHaveBeenCalled();
    expect(shown).toEqual([]);
    await Promise.all(ask());
    expect(close).toHaveBeenCalledOnce();
  });

  it("takes over without waiting for storage that never answers", async () => {
    vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "2");
    vi.resetModules();
    await import("./index.ts");
    const open = vi.spyOn(indexedDB, "open").mockImplementation(() => {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a request without any event
      return new EventTarget() as IDBOpenDBRequest;
    });
    await Promise.all(dispatch("activate", {}));
    expect(open).not.toHaveBeenCalled();
  });

  it("collects the late replacement reserved by the push's shared cleanup", async () => {
    vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "2");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    vi.resetModules();
    await import("./index.ts");
    const close = vi.fn<() => void>(() => {
      getNotifications.mockResolvedValue([]);
    });
    const orphan = {
      tag: jobTag(accountId, jobId),
      data: { instance: "late", shownAt: Date.now() - 31_000, approvalReplacement: true },
      close,
    };
    hasCache.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    getNotifications.mockResolvedValue([orphan]);
    await Promise.all(dispatch("push", { data: null }));
    expect(close).toHaveBeenCalledOnce();
    expect(hasCache).toHaveBeenCalledTimes(2);
  });

  it("survives a payload that is not JSON and a missing notification permission", async () => {
    permission = false;
    const broken = {
      data: {
        json: () => {
          throw new SyntaxError("x");
        },
      },
    };
    await expect(Promise.all(dispatch("push", broken))).resolves.toBeDefined();
    await expect(Promise.all(dispatch("push", { data: null }))).resolves.toBeDefined();
    expect(shown).toHaveLength(0);
  });

  it("survives a session that throws", async () => {
    opener = () => Promise.reject(new Error("wasm failed"));
    await expect(
      Promise.all(dispatch("push", pushEvent({ type: "sync", account_id: accountId, head: 1 }))),
    ).resolves.toBeDefined();
  });

  it("tells the open pages on rime-account about devices_changed and enrollment", async () => {
    await Promise.all(
      dispatch("push", pushEvent({ type: "devices_changed", account_id: accountId })),
    );
    await Promise.all(dispatch("push", pushEvent({ type: "enrollment", enrollment_id: jobId })));
    expect(channels.get("rime-account")?.posted).toEqual([
      { type: "devices_changed" },
      { type: "enrollment" },
    ]);
  });

  it.each([
    { protocol: "1", closed: 0 },
    { protocol: undefined, closed: 1 },
    { protocol: "2", closed: 1 },
  ])(
    "cleans the account's job notices after verified revocation only in protocol 2 ($protocol)",
    async ({ protocol, closed }) => {
      vi.stubEnv("VITE_RIME_JOB_PROTOCOL", protocol);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      vi.resetModules();
      await import("./index.ts");
      revoke.mockResolvedValueOnce(true);
      const tag = jobTag(accountId, jobId);
      const close = vi.fn<() => void>(() => {
        getNotifications.mockResolvedValue([]);
      });
      const notice = { tag, data: { instance: "revoked", shownAt: Date.now() - 31_000 }, close };
      getNotifications.mockResolvedValue([notice]);
      await Promise.all(
        dispatch("push", pushEvent({ type: "revoked", account_id: accountId, device_key: jobId })),
      );
      expect(revoke).toHaveBeenCalledOnce();
      expect(channels.get("rime-account")?.posted).toEqual([{ type: "revoked" }]);
      expect(getNotifications.mock.calls.filter(([filter]) => filter?.tag === tag)).toHaveLength(
        closed * 2,
      );
      expect(close).toHaveBeenCalledTimes(closed);
    },
  );

  it("closes the notification and opens the confirm page on click", async () => {
    const target = `/confirm?account=${accountId}&job=${jobId}&deadline=9`;
    let closed = false;
    await Promise.all(
      dispatch("notificationclick", {
        notification: { close: () => void (closed = true), data: { url: target } },
      }),
    );
    expect(closed).toBe(true);
    expect(opened).toEqual([`https://rime.example${target}`]);
  });

  it.each(["1", "2"])(
    "does not navigate twice if the OS owns the target (%s)",
    async (protocol) => {
      vi.stubEnv("VITE_RIME_JOB_PROTOCOL", protocol);
      vi.resetModules();
      await import("./index.ts");
      const params = `account=${accountId}&job=${jobId}&deadline=9`;
      const close = vi.fn<() => void>();
      await Promise.all(
        dispatch("notificationclick", {
          notification: {
            close,
            data: { url: `/confirm?${params}` },
            navigate: `https://rime.example/#approve&${params}`,
          },
        }),
      );
      expect(close).toHaveBeenCalledOnce();
      expect(opened).toEqual([]);
      expect(focused).toEqual([]);
    },
  );

  it("focuses an already-open confirm page on click", async () => {
    const target = `/confirm?account=${accountId}&job=${jobId}&deadline=9`;
    windows = [`https://rime.example${target}`];
    await Promise.all(
      dispatch("notificationclick", {
        notification: { close: () => {}, data: { url: target } },
      }),
    );
    expect(focused).toEqual([`https://rime.example${target}`]);
    expect(opened).toEqual([]);
  });

  it("uses the existing shared confirmation when a notification has an earlier deadline", async () => {
    vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "2");
    vi.resetModules();
    await import("./index.ts");
    const target = `/confirm?account=${accountId}&job=${jobId}&deadline=9`;
    const current = `https://rime.example/confirm?account=${accountId}&job=${jobId}&deadline=10`;
    windows = ["https://rime.example/", current];
    await Promise.all(
      dispatch("notificationclick", {
        notification: { close: () => {}, data: { url: target } },
      }),
    );
    expect(focused).toEqual([current]);
    expect(opened).toEqual([]);
  });

  it("records shared push receipt and click entry even if the notification cannot be dismissed", async () => {
    vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "2");
    vi.resetModules();
    await import("./index.ts");
    const deadline = 4102444800;
    const target = `/confirm?account=${accountId}&job=${jobId}&deadline=${deadline}`;
    await Promise.all(
      dispatch("push", pushEvent({ type: "job", job_id: jobId, account_id: accountId, deadline })),
    );
    await Promise.all(
      dispatch("notificationclick", {
        notification: {
          data: { url: target },
          close: () => {
            throw new TypeError("notification close failed");
          },
        },
      }),
    );
    const db = new Connection();
    try {
      const diagnostics = await ring(db);
      expect(diagnostics[0]).toMatchObject({ event: "push-received", job: jobId });
      expect(diagnostics).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: "notice-lookup-ok",
            job: jobId,
            attempt: diagnostics[0]?.attempt,
            count: 0,
          }),
          expect.objectContaining({
            event: "notice-general",
            job: jobId,
            attempt: diagnostics[0]?.attempt,
          }),
          expect.objectContaining({ event: "click" }),
          expect.objectContaining({ event: "click-dismiss-failed" }),
          expect.objectContaining({ event: "click-clients", count: 0, job: jobId }),
          expect.objectContaining({ event: "click-open-ok", job: jobId }),
        ]),
      );
      expect(JSON.stringify(diagnostics)).not.toContain(accountId);
      expect(JSON.stringify(diagnostics)).not.toContain("notification close failed");
      expect(opened).toEqual([`https://rime.example${target}`]);
    } finally {
      db.close();
    }
  });

  it("tells the page released once for a job without an account, and nothing to a late approval.get", async () => {
    vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "1");
    vi.resetModules();
    await import("./index.ts");
    await Promise.all(
      dispatch(
        "push",
        pushEvent({ type: "job", job_id: jobId, account_id: accountId, deadline: 4102444800 }),
      ),
    );
    const released = { type: "approval.released", accountId, jobId, attempt: expect.any(String) };
    expect(channels.get("rime-approval")?.posted).toEqual([released]);
    channels.get("rime-approval")?.listener?.({ data: { type: "approval.get", accountId, jobId } });
    expect(channels.get("rime-approval")?.posted).toEqual([released]);
  });
});

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const runTarget = `/confirm?account=${accountId}&job=${jobId}&deadline=4102444800`;
const click = () =>
  Promise.all(
    dispatch("notificationclick", {
      notification: { close: () => {}, data: { url: runTarget } },
    }),
  );
async function rows() {
  const db = new Connection();
  try {
    return await ring(db);
  } finally {
    db.close();
  }
}
/** A tick from a page that carries a run ID question (the only way the question is asked). */
function query(nonce: string, url = "https://rime.example/clients", data?: object) {
  const reply = vi.fn<(message: unknown) => void>();
  const waits = dispatch("message", {
    isTrusted: true,
    data: data ?? { type: "approval.tick", account: accountId, run_query: nonce },
    source: { url, type: "window", id: "window-1" },
    ports: [{ postMessage: reply }],
  });
  return { reply, waits };
}
function failPort(): never {
  throw new Error("port closed");
}
function abortRingWrite(tx: IDBTransaction, key?: IDBValidKey): void {
  if (key === "events") tx.abort();
}

describe("push-done (B1 diagnostics)", () => {
  it.each([undefined, "2"])(
    "ends each push with a push-done row after its other rows, with the count of pending ring writes (%s)",
    async (protocol) => {
      vi.stubEnv("VITE_RIME_JOB_PROTOCOL", protocol);
      vi.resetModules();
      await import("./index.ts");
      await Promise.all(
        dispatch(
          "push",
          pushEvent({ type: "job", job_id: jobId, account_id: accountId, deadline: 4102444800 }),
        ),
      );
      const saved = await rows();
      const traced = saved.find((row) => row.event === "push-windows");
      const done = saved.filter((row) => row.event === "push-done");
      expect(done).toEqual([
        expect.objectContaining({
          attempt: traced?.attempt,
          run: traced?.run,
          count: expect.any(Number),
          durationMs: expect.any(Number),
        }),
      ]);
      expect(saved.at(-1)?.event).toBe("push-done");
    },
  );
});

describe("SW event lifetime (B1, t442 option 2)", () => {
  const jobPush = { type: "job", job_id: jobId, account_id: accountId, deadline: 4102444800 };

  it("a push's event stays open until a notification journal call that outlived its 100 ms has settled", async () => {
    vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "2");
    vi.resetModules();
    await import("./index.ts");
    const slow = delayFirst(`/job/${encodeURIComponent(jobTag(accountId, jobId))}`, 300);
    await Promise.all(dispatch("push", pushEvent(jobPush)));
    const ended = Date.now();
    // The push gave up on the call after 100 ms and showed the common notice, but kept the call in its event.
    expect(slow.started).toBeDefined();
    expect(shown.at(-1)?.options.tag).toBe(UPDATE_TAG);
    expect(slow.settled).toBeDefined();
    expect(ended).toBeGreaterThanOrEqual(Number(slow.settled));
  });

  // t450: iOS may end the SW while the push is still held; push-received and the start row are on disk by then.
  it("a push whose own work does not settle has its start row and push-received on disk while it is held", async () => {
    vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "2");
    vi.resetModules();
    await import("./index.ts");
    const session = Promise.withResolvers<null>();
    openShared.mockReturnValueOnce(session.promise);
    const waits = dispatch("push", pushEvent(jobPush));
    await new Promise((resolve) => {
      setTimeout(resolve, 3600);
    });
    expect(await new WorkerDiagnostics(new Connection()).read()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ event: "sw-event-start", swEvent: "push" }),
        expect.objectContaining({ event: "push-received", job: jobId }),
      ]),
    );
    session.resolve(null);
    await Promise.all(waits);
  }, 15_000);

  it("a push writes all its rows in one transaction of the diagnostics database, and none in the main database", async () => {
    vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "2");
    vi.resetModules();
    await import("./index.ts");
    const ringWrites = spyRingWrites();
    await Promise.all(dispatch("push", pushEvent(jobPush)));
    expect(ringWrites).toEqual(["rime-diagnostics"]);
    const saved = await new WorkerDiagnostics(new Connection()).read();
    expect(saved.length).toBeGreaterThan(5);
    expect(saved.at(0)).toMatchObject({ event: "sw-event-start", swEvent: "push" });
    expect(saved.at(-2)?.event).toBe("push-done");
    expect(saved.at(-1)).toMatchObject({
      event: "sw-event-end",
      swEvent: "push",
      result: "ok",
      pending: 0,
      run: saved.at(0)?.run,
      attempt: saved.at(0)?.attempt,
      count: expect.any(Number),
      durationMs: expect.any(Number),
    });
  });
});

describe("SW run ID (R1d-2 diagnostics)", () => {
  it.each(["1", "2"])(
    "push, click and query share one run ID per SW global, and a restart draws a new one (%s)",
    async (protocol) => {
      vi.stubEnv("VITE_RIME_JOB_PROTOCOL", protocol);
      vi.resetModules();
      await import("./index.ts");
      await Promise.all(
        dispatch(
          "push",
          pushEvent({ type: "job", job_id: jobId, account_id: accountId, deadline: 4102444800 }),
        ),
      );
      await click();
      const first = await rows();
      const run = first.find((row) => row.event === "push-windows")?.run;
      expect(run).toMatch(uuid);
      expect(first.filter((row) => row.event === "click")).toEqual([
        expect.objectContaining({ run }),
      ]);
      expect(first.find((row) => row.event === "click-windows")?.run).toBe(run);
      const nonce = crypto.randomUUID();
      const { reply } = query(nonce);
      expect(reply).toHaveBeenCalledExactlyOnceWith({ type: "rime.worker-run", nonce, run });

      // A new SW global (the browser stopped and started the worker) answers with a new ID.
      vi.resetModules();
      await import("./index.ts");
      await click();
      const clicks = (await rows()).filter((row) => row.event === "click");
      expect(clicks).toHaveLength(2);
      expect(clicks[1]?.run).toMatch(uuid);
      expect(clicks[1]?.run).not.toBe(run);
      const again = query(crypto.randomUUID());
      expect(again.reply).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ run: clicks[1]?.run }),
      );
    },
  );

  // 直し 2（t339-2 の 1）: only a tick that is valid as a tick (with its account) gets an answer.
  it.each([
    ["1", "no account", {}],
    ["1", "a malformed account", { account: "not-an-account" }],
    ["2", "no account", {}],
    ["2", "a malformed account", { account: "A".repeat(64) }],
  ] as const)(
    "(protocol %s) a tick-shaped question with %s gets no answer and starts no work",
    async (protocol, _label, account) => {
      vi.stubEnv("VITE_RIME_JOB_PROTOCOL", protocol);
      vi.resetModules();
      await import("./index.ts");
      const nonce = crypto.randomUUID();
      const { reply, waits } = query(nonce, undefined, {
        type: "approval.tick",
        run_query: nonce,
        ...account,
      });
      expect(reply).not.toHaveBeenCalled();
      expect(waits).toEqual([]);
    },
  );

  it("a failing answer port does not stop the tick", async () => {
    vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "2");
    vi.resetModules();
    await import("./index.ts");
    openShared.mockClear();
    const waits = dispatch("message", {
      isTrusted: true,
      data: { type: "approval.tick", account: accountId, run_query: crypto.randomUUID() },
      source: { url: "https://rime.example/", type: "window", id: "window-1" },
      ports: [{ postMessage: failPort }],
    });
    expect(waits.length).toBeGreaterThan(0);
    await Promise.all(waits);
    expect(openShared).toHaveBeenCalled();
  });

  it("a shared tick that carries a question is still handled as the tick", async () => {
    vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "2");
    vi.resetModules();
    await import("./index.ts");
    openShared.mockClear();
    const { reply, waits } = query(crypto.randomUUID());
    expect(reply).toHaveBeenCalledOnce();
    expect(waits.length).toBeGreaterThan(0);
    await Promise.all(waits);
    expect(openShared).toHaveBeenCalled();
  });

  it("answers only a same-origin window, with only the type, nonce and run ID", async () => {
    vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "1");
    vi.resetModules();
    await import("./index.ts");
    const nonce = crypto.randomUUID();
    expect(query(nonce, "https://other.example/").reply).not.toHaveBeenCalled();
    expect(query("not-a-uuid").reply).not.toHaveBeenCalled();
    const reply = vi.fn<(message: unknown) => void>();
    expect(
      dispatch("message", {
        isTrusted: false,
        data: { type: "approval.tick", account: accountId, run_query: nonce },
        source: { url: "https://rime.example/", type: "window", id: "window-1" },
        ports: [{ postMessage: reply }],
      }),
    ).toEqual([]);
    expect(reply).not.toHaveBeenCalled();
    // A question on its own (not on a tick) gets no answer: a diagnostic never wakes the worker by itself.
    expect(
      query(nonce, undefined, { type: "rime.worker-run", nonce }).reply,
    ).not.toHaveBeenCalled();
    const answered = query(nonce);
    // The question adds no work to the tick (this default build ignores the tick itself).
    expect(answered.waits).toEqual([]);
    const message = answered.reply.mock.calls[0]?.[0];
    expect(Object.keys(message as object).toSorted()).toEqual(["nonce", "run", "type"]);
    expect(JSON.stringify(message)).not.toContain("rime.example");
    expect(JSON.stringify(message)).not.toContain("service-worker");
  });

  it("writes the first click row before landing, and lands even when the row cannot be saved", async () => {
    await click();
    const saved = await rows();
    // The handler's first row is the one `click`, with the run ID.
    expect(saved.find((row) => row.event.startsWith("click"))).toMatchObject({
      event: "click",
      run: expect.stringMatching(uuid),
    });
    expect(saved.filter((row) => row.event === "click")).toHaveLength(1);

    opened.length = 0;
    // oxlint-disable-next-line typescript/unbound-method -- Rebound to the intercepted object store.
    const put = IDBObjectStore.prototype.put;
    const fail = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key,
    ) {
      const result = put.call(this, value, key);
      abortRingWrite(this.transaction, key);
      return result;
    });
    try {
      await click();
      expect(opened).toEqual([`https://rime.example${runTarget}`]);
    } finally {
      fail.mockRestore();
    }
    const db = new Connection();
    try {
      const diagnostics = new WorkerDiagnostics(db);
      expect(await diagnostics.readFailures()).toBeGreaterThan(0);
      // The failed rows are counted, not written: the ring still holds the first click only.
      expect((await diagnostics.read()).filter((row) => row.event === "click")).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});

describe("service worker without a required feature", () => {
  const drops: [string, Record<string, unknown>][] = [
    [
      "Promise.withResolvers",
      { Promise: Object.create(Promise, { withResolvers: { value: undefined } }) as unknown },
    ],
    ["AbortSignal.any", { AbortSignal: { timeout: () => 0 } }],
    ["AbortSignal.timeout", { AbortSignal: { any: () => 0 } }],
    ["IndexedDB", { indexedDB: undefined }],
    ["BroadcastChannel", { BroadcastChannel: undefined }],
    ["WebAssembly.instantiate", { WebAssembly: { Module: () => null, Instance: () => null } }],
    ["WebAssembly.Module", { WebAssembly: { instantiate: () => null, Instance: () => null } }],
    ["WebAssembly.Instance", { WebAssembly: { instantiate: () => null, Module: () => null } }],
    ["structuredClone", { structuredClone: undefined }],
    [
      "crypto.subtle.digest",
      { crypto: { subtle: {}, randomUUID: () => "x", getRandomValues: () => null } },
    ],
    [
      "crypto.randomUUID",
      { crypto: { subtle: { digest: () => null }, getRandomValues: () => null } },
    ],
    [
      "crypto.getRandomValues",
      { crypto: { subtle: { digest: () => null }, randomUUID: () => "x" } },
    ],
    ["Array.toSorted", { Array: { prototype: {} } }],
    ["String.isWellFormed", { String: { prototype: {} } }],
    [
      "AbortSignal.throwIfAborted",
      { AbortSignal: { any: () => 0, timeout: () => 0, prototype: {} } },
    ],
    ["Notification.navigate", { Notification: { prototype: {} } }],
    ["indexedDB.open", { indexedDB: {} }],
    ["locks.request", { navigator: { locks: {} } }],
  ];

  it.each(drops)("%s が無ければ、ジョブを処理せず一般の通知だけを出す", async (_name, gone) => {
    listeners.clear();
    shown.length = 0;
    removed = gone;
    vi.resetModules();
    install();
    await import("./index.ts");
    expect([...listeners.keys()].toSorted()).toEqual([
      "activate",
      "fetch",
      "install",
      "notificationclick",
      "push",
    ]);
    await Promise.all(
      dispatch(
        "push",
        pushEvent({ type: "job", job_id: jobId, account_id: accountId, deadline: 9 }),
      ),
    );
    expect(shown).toEqual([
      {
        title: "Rime",
        options: {
          body: "この iOS では使えません。iOS 18.5 以降に更新してください",
          tag: "rime-unsupported",
          navigate: "https://rime.example/",
        },
      },
    ]);
    expect(openShared).not.toHaveBeenCalled();
  });

  it("通知 API（showNotification）が無くても、push・クリックで同期の例外を出さず何も始めない", async () => {
    listeners.clear();
    shown.length = 0;
    vi.resetModules();
    install();
    const self = globalThis.self as unknown as { registration: Record<string, unknown> };
    self.registration = {};
    await import("./index.ts");
    expect(() => dispatch("push", pushEvent({ type: "job", job_id: jobId }))).not.toThrow();
    await Promise.all(dispatch("push", pushEvent({ type: "job", job_id: jobId })));
    expect(() =>
      dispatch("notificationclick", { notification: { close: () => {} } }),
    ).not.toThrow();
    expect(shown).toEqual([]);
    expect(openShared).not.toHaveBeenCalled();
  });

  it("別の機能だけが無く通知は出せるとき、続けて受けた push のすべてに一般通知を出す", async () => {
    listeners.clear();
    shown.length = 0;
    removed = { structuredClone: undefined };
    vi.resetModules();
    install();
    await import("./index.ts");
    await Promise.all(
      [0, 1, 2].flatMap(() => dispatch("push", pushEvent({ type: "sync", account_id: accountId }))),
    );
    expect(shown).toHaveLength(3);
    expect(shown.every((n) => n.title === "Rime")).toBe(true);
  });
});

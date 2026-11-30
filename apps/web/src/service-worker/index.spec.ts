/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, import/max-dependencies, typescript/no-unsafe-type-assertion, typescript/no-unsafe-assignment -- 試験の差し替え（fake）と、describe の長さ */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { CLEANUP_NOTIFICATIONS, notificationStamp } from "../lib/worker/notification-cleanup.ts";
import { jobNotice, jobTag, NOTICE_UPDATE, UPDATE_TAG } from "../lib/worker/notice.ts";
import { rawCommit, freshFactory, hex } from "../lib/storage/test-support.ts";
import { rememberAnchorProbe } from "../lib/storage/index.ts";
import { Connection } from "../lib/storage/connection.ts";
import { STORES } from "../lib/storage/schema.ts";
import { recordCleanup } from "../lib/storage/notification-mailbox.ts";
import { WorkerDiagnostics } from "../lib/worker/diagnostics.ts";

import type { JobOutcome } from "@rime/api-types";
import type { Jobs } from "../lib/signer/jobs.ts";
import { approvalKey, emptySharedState } from "../lib/sync/shared-state.ts";
import type { PermissionLog } from "../lib/sync/types.ts";
import { displayHash } from "../lib/sync/shared-wire.ts";
import type { ApprovalPending } from "../lib/sync/shared-types.ts";
import { seedCurrentAccount } from "../lib/storage/test-job-support.ts";
import type { SharedSession, SharedWorker as ProductWorker } from "../lib/worker/shared-worker.ts";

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
const openShared = vi.fn<() => Promise<SharedSession | null>>(() => Promise.resolve(null));
let onDisplay: ((options: NotificationOptions) => void) | undefined;
let workerDb: Connection | undefined;
const revoke = vi.fn<() => Promise<boolean>>(() => Promise.resolve(false));

vi.mock("../lib/worker/session.ts", () => ({
  openWorkerSession: () => () => opener(),
}));
vi.mock("../lib/worker/session-runtime.ts", () => ({
  useWorkerConnection: (db: Connection) => {
    workerDb = db;
  },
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
          match: (url: string) => Promise.resolve(cached.get(url)?.clone()),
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
        onDisplay?.(options);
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
  openShared.mockReset().mockResolvedValue(null);
  onDisplay = undefined;
  workerDb = undefined;
  removed = {};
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
      "install",
      "message",
      "notificationclick",
      "push",
    ]);
  });

  it("shows a notice for a push even when nothing else is possible", async () => {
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

  it.each([undefined, "2"])(
    "shows the general notification for a probe in default builds (%s)",
    async (protocol) => {
      vi.stubEnv("VITE_RIME_JOB_PROTOCOL", protocol);
      vi.resetModules();
      await import("./index.ts");
      await Promise.all(dispatch("push", pushEvent(probe)));
      expect(shown).toHaveLength(1);
      expect(shown[0]?.options).toMatchObject({ tag: UPDATE_TAG, body: NOTICE_UPDATE });
      expect(await new WorkerDiagnostics(new Connection()).read()).not.toContainEqual(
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
    const events = await new WorkerDiagnostics(new Connection()).read();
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
    expect(await new WorkerDiagnostics(new Connection()).read()).toContainEqual(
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
    const records = await new WorkerDiagnostics(new Connection()).read();
    expect(records.map((row) => row.event)).toEqual([
      "probe-received",
      source,
      "probe-showing",
      "probe-shown",
    ]);
    expect(
      new Set(records.map(({ attempt, probeVariant }) => `${attempt}:${probeVariant}`)),
    ).toEqual(new Set([`${probe.reservation_id}:v7`]));
  });

  it.each([undefined, "2"])(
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
    expect(
      (await new WorkerDiagnostics(new Connection()).read()).map(({ event }) => event),
    ).toEqual(["probe-declarative-fallback"]);
  });

  it("records a V6 click on browsers that dispatch it without masking the direct navigation result", async () => {
    vi.stubGlobal("RIME_NOTIFICATION_PROBE", true);
    const title = `Rime 試験通知 / v6 / ${probe.reservation_id}`;
    await Promise.all(dispatch("notificationclick", { notification: { title, close: () => {} } }));
    expect(opened).toEqual([]);
    expect(await new WorkerDiagnostics(new Connection()).read()).toEqual([
      expect.objectContaining({
        event: "click",
        attempt: probe.reservation_id,
        probeVariant: "v6",
      }),
    ]);
  });

  it("uses waitUntil to collect notifications for browser cleanup messages", async () => {
    expect(dispatch("message", { isTrusted: false, data: CLEANUP_NOTIFICATIONS })).toEqual([]);
    expect(dispatch("message", { isTrusted: true, data: "other" })).toEqual([]);
    const pending = dispatch("message", { isTrusted: true, data: CLEANUP_NOTIFICATIONS });
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    expect(hasCache).toHaveBeenCalledOnce();
  });

  it("replays a recorded cleanup on activation without opening a job session", async () => {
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
    await Promise.all(dispatch("activate", {}));
    expect(close).toHaveBeenCalledOnce();
    expect(openShared).not.toHaveBeenCalled();
    expect(shown).toEqual([]);
    await Promise.all(dispatch("activate", {}));
    expect(close).toHaveBeenCalledOnce();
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
    { protocol: undefined, closed: 0 },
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

  it.each([undefined, "2"])(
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
      const diagnostics = await new WorkerDiagnostics(db).read();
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

async function pendingJob(deadline: number) {
  const origin = "https://rime.example";
  const db = new Connection();
  const device = hex(2);
  await seedCurrentAccount(db, device, accountId);
  const shared = emptySharedState();
  const display = { appName: "fixture", method: "connect" };
  const record: ApprovalPending = {
    kind: "approval_pending",
    jobId,
    approvalFence: 1,
    client: hex(4),
    requestId: "r",
    requestHash: hex(5),
    display,
    displayHash: displayHash(display),
    expiryResponseEventId: hex(6),
    validUntilMax: deadline,
  };
  shared.pendingApprovals.set(approvalKey(record), {
    author: device,
    originSeq: 1,
    createdAt: deadline - 900,
    record,
  });
  const outcome = vi.fn<() => Promise<JobOutcome>>().mockResolvedValue({
    job_id: jobId,
    state: "awaiting_approval",
    approval: { fence: 1, deadline },
    session_applied: false,
  });
  const open = async (): Promise<SharedSession> => {
    // The production modules issue the device reference for this SW instance.
    const { observeCurrentDevice } = await import("../lib/storage/index.ts");
    const runtimeDb = workerDb;
    if (runtimeDb === undefined) throw new Error("missing SW connection");
    const current = await observeCurrentDevice(runtimeDb, origin, { key: device });
    if (current === undefined) throw new Error("missing paired device");
    return {
      account: accountId,
      device,
      current,
      jobs: {
        api: { now: () => Math.floor(Date.now() / 1000), origin },
        outcome,
      } as unknown as Jobs,
      log: {
        catchUp: () =>
          Promise.resolve({
            result: "current",
            snapshot: { shared, members: [device], lastNarrowing: () => 0 },
          }),
      } as unknown as PermissionLog,
      run: () => Promise.resolve({ kind: "ignored" }),
      close() {},
    };
  };
  return { open, outcome };
}

/* oxlint-disable vitest/no-conditional-in-test -- one physical-list fixture dispatches each configured SW entry */

it.each([
  "job push",
  "same push event tick",
  "later tick message",
  "later sync push tick",
  "notification tap",
  "resume message",
  "cleanup slot resume",
  "migration exception",
] as const)("D7: physical job notices stay within the cap at %s", async (entry) => {
  vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "2");
  vi.resetModules();
  const { SharedWorker } = await import("../lib/worker/shared-worker.ts");
  const deadline = Math.floor(Date.now() / 1000) + 900;
  const { open, outcome } = await pendingJob(deadline);
  if (entry === "same push event tick") openShared.mockImplementation(open);
  openShared.mockImplementationOnce(open);
  const tag = jobTag(accountId, jobId);
  const oldTag = `${tag}:temporary`;
  const legacy = jobNotice(accountId, jobId, deadline, false);
  const exception = entry === "migration exception";
  const restored = entry === "cleanup slot resume";
  const sync = entry === "later sync push tick";
  const baseTags = exception ? [oldTag, tag, UPDATE_TAG] : [oldTag, UPDATE_TAG];
  const visible = new Map<string, { tag: string; data: unknown; close(): void }>();
  // Only this job and, for the sync row, a control U are issued in this fixture.
  const jobNotices = () =>
    [...visible.values()]
      .filter(
        (notice) =>
          notice.tag !== UPDATE_TAG || notificationStamp(notice)?.commonReason !== undefined,
      )
      .map((notice) => notice.tag)
      .toSorted();
  const counts: number[] = [];
  let reclaimed = false;
  const old = {
    tag: oldTag,
    data: {
      ...legacy.options.data,
      shownAt: Date.now(),
      instance: crypto.randomUUID(),
      temporary: restored,
    },
    close() {
      if (!reclaimed) return;
      visible.delete(oldTag);
      counts.push(jobNotices().length);
    },
  };
  visible.set(oldTag, old);
  if (exception)
    visible.set(tag, {
      tag,
      data: { shownAt: Date.now(), instance: crypto.randomUUID() },
      close() {},
    });
  counts.push(jobNotices().length);
  getNotifications.mockImplementation((filter) =>
    Promise.resolve(
      [...visible.values()].filter(
        (notice) => filter?.tag === undefined || filter.tag === notice.tag,
      ),
    ),
  );
  // P1 applies on both tags. WebKit can refuse every early close.
  onDisplay = (options) => {
    const displayedTag = options.tag ?? "";
    visible.set(displayedTag, { tag: displayedTag, data: options.data, close() {} });
    counts.push(jobNotices().length);
  };
  let pushEnd: string[] = [];
  // oxlint-disable-next-line typescript/unbound-method -- called with the actual worker as receiver
  const push = SharedWorker.prototype.push;
  const observePush = vi.spyOn(SharedWorker.prototype, "push").mockImplementation(async function (
    this: ProductWorker,
    ...args
  ) {
    await push.call(this, ...args);
    pushEnd = jobNotices();
  });
  try {
    await import("./index.ts");
    await Promise.all(
      dispatch("push", pushEvent({ type: "job", account_id: accountId, job_id: jobId, deadline })),
    );
    expect(pushEnd).toEqual(baseTags.toSorted());
    if (entry !== "job push" && entry !== "same push event tick" && !exception) {
      vi.resetModules();
      await import("./index.ts");
      openShared.mockImplementation(open);
      const message = (type: "approval.tick" | "approval.resume") =>
        dispatch("message", {
          data: { type, account: accountId, job: jobId },
          isTrusted: true,
          source: { type: "window", url: "https://rime.example/" },
        });
      if (restored) {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(Date.now() + 31_001);
        reclaimed = true;
        await Promise.all(
          dispatch("message", { data: CLEANUP_NOTIFICATIONS, isTrusted: true, source: null }),
        );
      } else if (entry === "notification tap")
        await Promise.all(dispatch("notificationclick", { notification: old }));
      else if (sync)
        await Promise.all(
          dispatch("push", pushEvent({ type: "sync", account_id: accountId, head: 1 })),
        );
      else
        await Promise.all(
          message(entry === "resume message" ? "approval.resume" : "approval.tick"),
        );
    }
    expect(outcome.mock.calls.length > 1).toBe(entry !== "job push" && !exception);
    const diagnostics = await new WorkerDiagnostics(new Connection()).read();
    expect(diagnostics.some((row) => row.reason === "legacy-exception")).toBe(exception);
    expect(Math.max(...counts)).toBeLessThanOrEqual(exception ? 3 : 2);
    const finalTags = restored ? [tag, UPDATE_TAG] : baseTags;
    expect(jobNotices()).toEqual((sync ? [oldTag, tag] : finalTags).toSorted());
    expect([...visible.keys()].toSorted()).toEqual(
      (sync ? [oldTag, tag, UPDATE_TAG] : finalTags).toSorted(),
    );
  } finally {
    observePush.mockRestore();
  }
});

/* oxlint-enable vitest/no-conditional-in-test */

/* oxlint-disable eslint/max-lines, unicorn/consistent-function-scoping, typescript/no-unsafe-assignment -- 試験: 不正な push の表と、観測の失敗の差し替え */
/* oxlint-disable typescript/strict-void-return, typescript/no-confusing-void-expression -- 試験: 未解決の Promise の差し替え */
/* oxlint-disable vitest/valid-expect, eslint/no-await-in-loop, typescript/no-base-to-string -- 試験: 失敗した項目名の表示・条件つきの検査・ループの中の待ち・fetch の差し替え */
/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- 試験: SW のグローバルの差し替えと、封筒の検査 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { freshFactory } from "../lib/storage/test-support.ts";

// 観測を有効にした SW の配線を、SW のグローバルと fetch を差し替えて試験する。
// 送信先は fetch の差し替えで、実際にはどこへも送らない。
const accountId = "aa".repeat(32);
const jobId = "bb".repeat(32);
const SECRET = "nsec1canarysecret0001xxxxxxxxxxxxxxxxx";
const DSN = "https://publickey@sentry.example.invalid/7";

type Listener = (event: unknown) => void;
const listeners = new Map<string, Listener>();
let opener: () => Promise<unknown> = () => Promise.resolve(null);
let config: Response | Error = new Response('{"enabled":true}', { status: 200 });
let calls: { url: string; init: RequestInit | undefined }[] = [];
let hangObservability = false;
let noticesShown = 0;
let cacheChecks = 0;

vi.mock("../lib/worker/session.ts", () => ({ openWorkerSession: () => () => opener() }));
let sharedOpens = 0;
vi.mock("../lib/worker/shared-session.ts", () => ({
  openSharedSession: () => () => {
    sharedOpens += 1;
    return Promise.resolve(null);
  },
}));
vi.mock("../lib/worker/session-runtime.ts", () => ({
  useWorkerConnection: () => {},
  syncClock: () => () => Promise.resolve(true),
}));

class FakeChannel {
  postMessage(): void {}
  addEventListener(): void {}
}

function install(enabled: boolean): void {
  const cached = new Map<string, Response>();
  vi.stubGlobal("RIME_OBS_BUILD", enabled);
  vi.stubGlobal("RIME_OBS_DSN", DSN);
  vi.stubGlobal("indexedDB", freshFactory());
  vi.stubGlobal("BroadcastChannel", FakeChannel);
  vi.stubGlobal("fetch", (input: unknown, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    if (String(input) === "/rime-obs.json") {
      return config instanceof Error ? Promise.reject(config) : Promise.resolve(config.clone());
    }
    // 観測先が応答しない（未解決のまま）状態を作れる。
    if (hangObservability && String(input).includes("sentry.example.invalid"))
      return new Promise<Response>(() => {});
    return Promise.resolve(new Response("{}", { status: 200 }));
  });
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
    BroadcastChannel: globalThis.BroadcastChannel,
    navigator: globalThis.navigator,
    Notification: { prototype: { navigate: "" } },
    location: { origin: "https://rime.example", href: "https://rime.example/sw.js" },
    addEventListener: (type: string, listener: Listener) => void listeners.set(type, listener),
    skipWaiting: () => Promise.resolve(),
    caches: {
      has: () => {
        cacheChecks += 1;
        return Promise.resolve(false);
      },
      open: () =>
        Promise.resolve({
          match: (url: string) => Promise.resolve(cached.get(url)?.clone()),
          put: (url: string, response: Response) => {
            cached.set(url, response);
            return Promise.resolve();
          },
        }),
    },
    clients: {
      claim: () => Promise.resolve(),
      matchAll: () => Promise.resolve([]),
      openWindow: () => Promise.resolve({}),
    },
    registration: {
      getNotifications: () => Promise.resolve([]),
      showNotification: () => {
        noticesShown += 1;
        return Promise.resolve();
      },
    },
  });
}

function dispatch(type: string, event: Record<string, unknown>): Promise<unknown>[] {
  const waits: Promise<unknown>[] = [];
  listeners.get(type)?.({
    ...event,
    waitUntil: (promise: Promise<unknown>) => void waits.push(promise),
  });
  return waits;
}

const pushEvent = (data: unknown) => ({ data: { json: () => data } });
const job = { type: "job", job_id: jobId, account_id: accountId, deadline: 4102444800 };

async function boot(
  enabled: boolean,
  runtimeConfig: Response | Error = new Response('{"enabled":true}', { status: 200 }),
): Promise<void> {
  listeners.clear();
  calls = [];
  config = runtimeConfig;
  opener = () => Promise.resolve(null);
  sharedOpens = 0;
  noticesShown = 0;
  cacheChecks = 0;
  vi.resetModules();
  install(enabled);
  await import("./index.ts");
}

const posts = () => calls.filter(({ url }) => url.includes("sentry.example.invalid"));
const wire = () =>
  posts()
    .map(({ init }) => String(init?.body ?? ""))
    .join("\n");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  hangObservability = false;
});

describe("the default build", () => {
  beforeEach(async () => {
    await boot(false);
  });

  it("makes no network request at all for pushes, clicks and errors", async () => {
    opener = () => Promise.reject(new Error(SECRET));
    await Promise.all(dispatch("push", pushEvent(job)));
    await Promise.all(
      dispatch("notificationclick", {
        notification: {
          close: () => {},
          data: { url: `/confirm?account=${accountId}&job=${jobId}&deadline=9` },
        },
      }),
    );
    expect(calls).toEqual([]);
  });
});

describe("an observability build", () => {
  it("stays silent when the runtime config is absent, not enabled, or unreadable", async () => {
    for (const response of [
      new Response("<!doctype html>", { status: 200 }),
      new Response("", { status: 404 }),
      new Response('{"enabled":false}', { status: 200 }),
      new Error("offline"),
    ]) {
      await boot(true, response);
      await Promise.all(dispatch("push", pushEvent(job)));
      expect(posts()).toEqual([]);
      expect(new Set(calls.map(({ url }) => url))).toEqual(new Set(["/rime-obs.json"]));
    }
  });

  it("sends push and click measurements from the Service Worker", async () => {
    await boot(true);
    await Promise.all(dispatch("push", pushEvent(job)));
    await Promise.all(
      dispatch("notificationclick", {
        notification: {
          close: () => {},
          data: { url: `/confirm?account=${accountId}&job=${jobId}&deadline=9` },
        },
      }),
    );
    expect(posts().length).toBeGreaterThan(0);
    const body = wire();
    for (const name of [
      "sw.boot",
      "push.received",
      "job.timeline",
      "click.received",
      "click.timeline",
    ]) {
      expect(body, name).toContain(name);
    }
    expect(body).toContain("click>click-open>click-done");
    expect(body).not.toContain(accountId);
    expect(body).not.toContain(jobId);
    expect(body).not.toContain("rime.example");
    expect(body).not.toContain("confirm?");
    for (const { init } of posts()) {
      expect(init?.credentials).toBe("omit");
    }
  });

  it("reports an error by type and place only", async () => {
    vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "1");
    await boot(true);
    opener = () => Promise.reject(Object.assign(new TypeError(SECRET), { code: SECRET }));
    await Promise.all(dispatch("push", pushEvent(job)));
    const body = wire();
    expect(body).toContain("sw.error");
    expect(body).toContain("TypeError");
    expect(body).not.toContain(SECRET);
    expect(body).not.toContain("canarysecret");
  });

  it("keeps the shared push -> tick chain independent of a hanging observability endpoint", async () => {
    vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "2");
    hangObservability = true;
    await boot(true);
    // 登録の順: 観測の待ち（`observed` が先に登録する）、push → tick の鎖（waitForShared）。
    const [observed, work] = dispatch("push", pushEvent(job));
    const pending = Symbol("pending");
    const soon = (promise: Promise<unknown> | undefined) =>
      Promise.race([
        promise?.then(() => "settled"),
        new Promise((resolve) => {
          setTimeout(() => {
            resolve(pending);
          }, 300);
        }),
      ]);
    // 観測先の POST が未解決でも、push -> tick の鎖は終わり、tick（共有ワーカーの再走査）は始まっている。
    expect(await soon(work)).toBe("settled");
    expect(sharedOpens).toBeGreaterThan(0);
    // 観測の待ちは別の waitUntil。観測先が答えるまで（または上限まで）終わらない。
    expect(await soon(observed)).toBe(pending);
    expect(posts().length).toBeGreaterThan(0);
  });

  it("registers the observability wait separately for pushes and clicks", async () => {
    await boot(true);
    expect(dispatch("push", pushEvent(job)).length).toBeGreaterThanOrEqual(3);
    const clicks = dispatch("notificationclick", {
      notification: {
        close: () => {},
        data: { url: `/confirm?account=${accountId}&job=${jobId}&deadline=9` },
      },
    });
    expect(clicks.length).toBeGreaterThanOrEqual(4);
    await Promise.all(clicks);
  });

  it.each([
    [
      "an object that cannot become a string",
      { type: "job", job_id: Object.create(null), account_id: accountId, deadline: 9 },
    ],
    [
      "a throwing toString",
      {
        type: "job",
        job_id: {
          toString: () => {
            throw new Error("no");
          },
        },
      },
    ],
    ["a non-hex string", { type: "job", job_id: "not-a-job", account_id: accountId, deadline: 9 }],
    ["an array", { type: "job", job_id: [jobId] }],
  ])("a malformed push (%s) still gets the generic notice and cleanup", async (_name, body) => {
    await boot(true);
    await Promise.all(dispatch("push", pushEvent(body)));
    expect(noticesShown).toBe(1);
    expect(cacheChecks).toBeGreaterThan(0);
  });

  it("a failing observer never stops the notice or the cleanup", async () => {
    await boot(true);
    const { WorkerTimeline } = await import("../lib/observability/timeline.ts");
    const boom = () => {
      throw new Error("observer exploded");
    };
    const spies = [
      vi.spyOn(WorkerTimeline.prototype, "pushReceived").mockImplementation(boom),
      vi.spyOn(WorkerTimeline.prototype, "diagnostic").mockImplementation(boom),
      vi.spyOn(WorkerTimeline.prototype, "sharedReceived").mockImplementation(boom),
    ];
    await Promise.all(dispatch("push", pushEvent(job)));
    expect(noticesShown).toBe(1);
    expect(cacheChecks).toBeGreaterThan(0);
    for (const spy of spies) spy.mockRestore();
  });

  it("a failing observer in the shared push path leaves the notice, tick and cleanup running", async () => {
    vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "2");
    await boot(true);
    const { WorkerTimeline } = await import("../lib/observability/timeline.ts");
    const boom = () => {
      throw new Error("observer exploded");
    };
    const spies = [
      vi.spyOn(WorkerTimeline.prototype, "pushReceived").mockImplementation(boom),
      vi.spyOn(WorkerTimeline.prototype, "sharedReceived").mockImplementation(boom),
      vi.spyOn(WorkerTimeline.prototype, "sharedEnded").mockImplementation(boom),
    ];
    await Promise.all(dispatch("push", pushEvent(job)));
    expect(noticesShown).toBeGreaterThan(0);
    expect(sharedOpens).toBeGreaterThan(0);
    expect(cacheChecks).toBeGreaterThan(0);
    for (const spy of spies) spy.mockRestore();
  });
});

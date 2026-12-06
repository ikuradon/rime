/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, vitest/no-conditional-in-test, vitest/no-conditional-expect, typescript/no-unsafe-type-assertion -- Each matrix varies the transport, clock or lease and tests the same real HTTP and storage paths. */
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { AccountWasm, DeviceKey } from "../account/wasm.ts";
import { registrationClient } from "../account/writer-client.ts";
import { ApiClient } from "../api/index.ts";
import { acquireRegistration } from "../storage/index.ts";
import { isRecord } from "../api/error.ts";
import { freshFactory, hex, rawGet, rawPut, tab } from "../storage/test-support.ts";
import { seedCurrentAccount } from "../storage/test-job-support.ts";
import { COMPARISON_MS } from "./deadline.ts";
import { joinSourceSas, type SasStartContext } from "./sas-start.ts";

const origin = "https://rime.example";
const sid = hex(30, 16);
const account = hex(1);
const key = hex(2);
const rowKey = `sas:${origin}:sid:${sid}`;
const budget = `sas:${origin}:starts`;
const server = "/v1/server";
const get = `/v1/pairings/${sid}/messages`;
function pathOf(input: string | URL | Request): string {
  return new URL(input instanceof Request ? input.url : input).pathname;
}
const failure = (status: number, code: string, retry_after_ms?: number) =>
  Response.json({ error: { code, retry_after_ms } }, { status });
const missing = () => failure(404, "not_found");
const clock = () =>
  Response.json({
    api_version: 2,
    server_time: Math.floor(Date.now() / 1000),
    server_version: "fixture",
    vapid_public_key: "",
    relay_url: "",
    registration: "open",
  });
const mailbox = (messages: unknown[]) =>
  Response.json({ expires_at: Math.floor((Date.now() + COMPARISON_MS) / 1000), messages });
const commit = () => mailbox([{ role: "d2", message: { kind: "commit2", value: "AQ" } }]);

afterEach(() => vi.restoreAllMocks());

async function fixture(transport: typeof fetch, sleep?: SasStartContext["sleep"]) {
  const factory = freshFactory();
  const db = tab(factory);
  const otherTab = tab(factory);
  await seedCurrentAccount(db, key, account);
  const controller = new AbortController();
  const open = () =>
    acquireRegistration(db, {
      kind: "offer",
      mode: "sas",
      origin,
      expected: key,
      signal: controller.signal,
    });
  const lease = await open();
  const acceptSource = vi.fn<AccountWasm["SasAttempt"]["acceptSource"]>(() => {
    throw new Error("WASM rejected the commitment");
  });
  const api = new ApiClient(origin, 2, { publicKey: key, signRequest: () => "signed" }, transport);
  const run = (current = lease) =>
    joinSourceSas(
      {
        wasm: { SasAttempt: { acceptSource } } as unknown as AccountWasm,
        key: { publicKey: key } as DeviceKey,
        api: registrationClient(api.interruptOnAbort(), current.writer),
        lease: current,
        ...(sleep === undefined ? {} : { sleep }),
      },
      sid,
      account,
    );
  return {
    run,
    acceptSource,
    open,
    controller,
    lease,
    otherTab,
    row: () => rawGet(otherTab, "meta", rowKey),
    budget: () => rawGet(otherTab, "meta", budget),
    async close() {
      await lease.end().catch(() => {});
      db.close();
      otherTab.close();
    },
  };
}

test("404 returns the recorded slot before release and the same sid can start in another generation", async () => {
  const stamp = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(stamp);
  const f = await fixture((url) => Promise.resolve(pathOf(url) === server ? clock() : missing()));
  try {
    await rawPut(f.otherTab, "meta", budget, [stamp]);
    await expect(f.run()).rejects.toMatchObject({ reason: "missing", slotReturned: true });
    expect(await f.row()).toBeUndefined();
    expect(await f.budget()).toEqual([stamp]);
    expect(f.acceptSource).not.toHaveBeenCalled();
    expect(f.lease.signal.aborted).toBe(false);
    await f.lease.end();
    const after = await f.open();
    try {
      await expect(f.run(after)).rejects.toMatchObject({ reason: "missing", slotReturned: true });
      expect(await f.budget()).toEqual([stamp]);
    } finally {
      await after.end();
    }
  } finally {
    await f.close();
  }
});

test.each([
  { name: "clock 404", responses: [missing], sent: [server], code: "not_found", accepted: false },
  {
    name: "clock 429",
    responses: [() => failure(429, "rate_limited")],
    sent: [server],
    code: "rate_limited",
    accepted: false,
  },
  {
    name: "mismatched error and HTTP status",
    responses: [clock, () => failure(403, "not_found")],
    sent: [server, get],
    code: "not_found",
    accepted: false,
  },
  {
    name: "missing commit2",
    responses: [clock, () => mailbox([])],
    sent: [server, get],
    code: "not_found",
    accepted: false,
  },
  {
    name: "unreadable 404",
    responses: [clock, () => new Response("bad", { status: 404 })],
    sent: [server, get],
    code: "invalid_response",
    accepted: false,
  },
  {
    name: "WASM accept throws",
    responses: [clock, commit],
    sent: [server, get],
    code: "invalid_response",
    accepted: true,
  },
  {
    name: "resync 404",
    responses: [clock, () => failure(401, "unauthorized"), missing],
    sent: [server, get, server],
    code: "not_found",
    accepted: false,
  },
  {
    name: "resync 429",
    responses: [clock, () => failure(401, "unauthorized"), () => failure(429, "rate_limited")],
    sent: [server, get, server],
    code: "rate_limited",
    accepted: false,
  },
  {
    name: "F5: two readable 503s",
    responses: [clock, () => failure(503, "unavailable"), () => failure(503, "unavailable")],
    sent: [server, get, get],
    code: "unavailable",
    accepted: false,
  },
])("$name keeps the slot", async ({ responses, sent, code, accepted }) => {
  const paths: string[] = [];
  const f = await fixture((url) => {
    const respond = responses[paths.length];
    paths.push(pathOf(url));
    if (respond === undefined) throw new Error("extra request");
    return Promise.resolve(respond());
  });
  try {
    await expect(f.run()).rejects.toMatchObject({ code });
    expect(paths).toEqual(sent);
    expect(await f.row()).toBeDefined();
    expect(await f.budget()).toHaveLength(1);
    expect(f.acceptSource).toHaveBeenCalledTimes(accepted ? 1 : 0);
  } finally {
    await f.close();
  }
});

test.each(["server", "resync", "resend", "late-success"])(
  "enforces the acquisition deadline at %s",
  async (point) => {
    const stamp = Date.now();
    const time = vi.spyOn(Date, "now").mockReturnValue(stamp);
    const requests: string[] = [];
    const f = await fixture((url) => {
      const path = pathOf(url);
      requests.push(path);
      if (path === server) {
        if (requests.length === 3 && point === "resend")
          time.mockReturnValue(stamp + COMPARISON_MS - 7000);
        return Promise.resolve(clock());
      }
      if (point === "late-success") {
        time.mockReturnValue(stamp + COMPARISON_MS);
        return Promise.resolve(commit());
      }
      if (point === "resync") time.mockReturnValue(stamp + COMPARISON_MS - 7000);
      return Promise.resolve(failure(401, "unauthorized"));
    });
    try {
      if (point === "server") {
        // oxlint-disable-next-line typescript/unbound-method -- called with the intercepted object store
        const original = IDBObjectStore.prototype.add;
        vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
          this: IDBObjectStore,
          value: unknown,
          id?: IDBValidKey,
        ) {
          if (id === rowKey) time.mockReturnValue(stamp + COMPARISON_MS - 7000);
          return original.call(this, value, id);
        });
      }
      await expect(f.run()).rejects.toMatchObject({ code: "enrollment_closed" });
      expect(requests).toEqual(
        point === "server" ? [] : point === "resend" ? [server, get, server] : [server, get],
      );
      expect(f.acceptSource).not.toHaveBeenCalled();
      expect(await f.budget()).toHaveLength(1);
    } finally {
      await f.close();
    }
  },
);

test("a readable pairing 404 after 401 and resync is eligible", async () => {
  const requests: string[] = [];
  const f = await fixture((url) => {
    const path = pathOf(url);
    requests.push(path);
    return Promise.resolve(
      path === server ? clock() : requests.length === 2 ? failure(401, "unauthorized") : missing(),
    );
  });
  try {
    await expect(f.run()).rejects.toMatchObject({ reason: "missing", slotReturned: true });
    expect(requests).toEqual([server, get, server, get]);
  } finally {
    await f.close();
  }
});

test.each([undefined, 120_000])(
  "429 waits within the bounds and uses the final readable failure (%s)",
  async (delay) => {
    const requests: string[] = [];
    const sleep = vi.fn<NonNullable<SasStartContext["sleep"]>>(() => Promise.resolve());
    const f = await fixture((url) => {
      const path = pathOf(url);
      requests.push(path);
      return Promise.resolve(
        path === server
          ? clock()
          : requests.length === 2
            ? failure(429, "rate_limited", delay)
            : failure(403, "forbidden"),
      );
    }, sleep);
    try {
      await expect(f.run()).rejects.toMatchObject({ code: "forbidden" });
      expect(requests).toEqual([server, get, get]);
      expect(sleep).toHaveBeenCalledExactlyOnceWith(
        delay === undefined ? 2000 : 60_000,
        f.lease.signal,
      );
      expect(await f.budget()).toHaveLength(1);
    } finally {
      await f.close();
    }
  },
);

test("F5: a 401 after the 429 retry takes over when a clock resync cannot fit", async () => {
  const stamp = Date.now();
  const time = vi.spyOn(Date, "now").mockReturnValue(stamp);
  const requests: string[] = [];
  const sleep = vi.fn<NonNullable<SasStartContext["sleep"]>>(() => Promise.resolve());
  const f = await fixture((url) => {
    const path = pathOf(url);
    requests.push(path);
    if (path === server) return Promise.resolve(clock());
    if (requests.length === 2) return Promise.resolve(failure(429, "rate_limited"));
    time.mockReturnValue(stamp + COMPARISON_MS - 7000);
    return Promise.resolve(failure(401, "unauthorized"));
  }, sleep);
  try {
    await expect(f.run()).rejects.toMatchObject({ code: "enrollment_closed" });
    expect(requests).toEqual([server, get, get]);
    expect(sleep).toHaveBeenCalledExactlyOnceWith(2000, f.lease.signal);
    expect(await f.row()).toBeDefined();
    expect(await f.budget()).toHaveLength(1);
    expect(f.acceptSource).not.toHaveBeenCalled();
  } finally {
    await f.close();
  }
});

test("429 returns as soon as waiting plus the next request will not fit", async () => {
  const stamp = Date.now();
  const time = vi.spyOn(Date, "now").mockReturnValue(stamp);
  const delay = vi.fn<NonNullable<SasStartContext["sleep"]>>(() => Promise.resolve());
  const f = await fixture((url) => {
    if (pathOf(url) === server) return Promise.resolve(clock());
    time.mockReturnValue(stamp + COMPARISON_MS - 8001);
    return Promise.resolve(failure(429, "rate_limited"));
  }, delay);
  try {
    await expect(f.run()).rejects.toMatchObject({ reason: "busy", slotReturned: true });
    expect(delay).not.toHaveBeenCalled();
    expect(Date.now()).toBeLessThan(stamp + COMPARISON_MS);
    expect(await f.budget()).toEqual([]);
  } finally {
    await f.close();
  }
});

test.each([
  "comparison expiry",
  "lease expiry",
  "user stop",
  "owner lost",
  "storage failure",
  "result not delivered",
  "different generation",
])("the return transaction handles %s", async (condition) => {
  const now = Date.now();
  const time = vi.spyOn(Date, "now").mockReturnValue(now);
  const reached = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  const f = await fixture((url) => {
    if (pathOf(url) === server) return Promise.resolve(clock());
    reached.resolve();
    return response.promise;
  });
  // oxlint-disable-next-line typescript/unbound-method -- called with the intercepted object store
  const original = IDBObjectStore.prototype.delete;
  const remove = vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementation(function (
    this: IDBObjectStore,
    id: IDBValidKey | IDBKeyRange,
  ) {
    if (id === rowKey) {
      if (condition === "result not delivered")
        this.transaction.addEventListener(
          "complete",
          () => {
            f.controller.abort();
          },
          { once: true },
        );
      if (condition === "storage failure") throw new DOMException("fixture", "QuotaExceededError");
      if (condition === "user stop") f.controller.abort();
      if (condition === "comparison expiry") time.mockReturnValue(now + COMPARISON_MS);
      if (condition === "lease expiry") time.mockReturnValue(now + 15 * 60_000);
    }
    return original.call(this, id);
  });
  const ending = f.run();
  try {
    await reached.promise;
    if (condition === "owner lost") {
      const owner = await rawGet(f.otherTab, "meta", "registration-owner");
      if (!isRecord(owner)) throw new Error("expected owner record");
      await rawPut(f.otherTab, "meta", "registration-owner", {
        ...owner,
        id: crypto.randomUUID(),
      });
    }
    if (condition === "different generation") {
      const row = await f.row();
      if (!isRecord(row)) throw new Error("expected slot record");
      await rawPut(f.otherTab, "meta", rowKey, { ...row, generation: 777 });
    }
    response.resolve(missing());
    if (
      condition === "user stop" ||
      condition === "lease expiry" ||
      condition === "result not delivered"
    ) {
      await expect(ending).rejects.toMatchObject({ name: "AbortError" });
    } else {
      await expect(ending).rejects.toMatchObject({
        reason: "missing",
        slotReturned: condition === "comparison expiry",
      });
    }
    const returned = condition === "comparison expiry" || condition === "result not delivered";
    expect(await f.budget()).toHaveLength(returned ? 0 : 1);
    if (returned) expect(await f.row()).toBeUndefined();
    expect(f.acceptSource).not.toHaveBeenCalled();
  } finally {
    response.resolve(missing());
    remove.mockRestore();
    await f.close();
  }
});

test.each(["request timeout", "user stop", "unreachable", "cancel during 429"])(
  "%s is attributed to its own signal, with late replies discarded",
  async (end) => {
    const timeout = new AbortController();
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const requestTimeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) => (ms === 8000 ? timeout.signal : nativeTimeout(ms)));
    const sent = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    const waiting = Promise.withResolvers<void>();
    const f = await fixture(
      (url) => {
        if (pathOf(url) === server) return Promise.resolve(clock());
        sent.resolve();
        if (end === "unreachable") return Promise.reject(new TypeError("offline"));
        if (end === "cancel during 429") return Promise.resolve(failure(429, "rate_limited"));
        return response.promise;
      },
      (_ms, signal) =>
        new Promise((resolve) => {
          waiting.resolve();
          signal.addEventListener(
            "abort",
            () => {
              resolve();
            },
            { once: true },
          );
        }),
    );
    try {
      const ending = f.run();
      await sent.promise;
      if (end === "cancel during 429") await waiting.promise;
      if (end === "request timeout")
        timeout.abort(new DOMException("request timed out", "TimeoutError"));
      if (end === "user stop" || end === "cancel during 429") f.controller.abort();
      const returned = end === "request timeout" || end === "unreachable";
      await expect(ending).rejects.toMatchObject(
        returned ? { reason: "connection", slotReturned: true } : { name: "AbortError" },
      );
      response.resolve(commit());
      expect(requestTimeout).toHaveBeenCalledWith(8000);
      expect(f.acceptSource).not.toHaveBeenCalled();
      expect(await f.budget()).toHaveLength(returned ? 0 : 1);
    } finally {
      response.resolve(commit());
      await f.close();
    }
  },
);

test("the native eight second request deadline terminates a silent pairing GET", async () => {
  const reply = Promise.withResolvers<Response>();
  const f = await fixture((url) =>
    pathOf(url) === server ? Promise.resolve(clock()) : reply.promise,
  );
  try {
    await expect(f.run()).rejects.toMatchObject({ reason: "connection", slotReturned: true });
    reply.resolve(commit());
    expect(await f.budget()).toEqual([]);
    expect(f.acceptSource).not.toHaveBeenCalled();
  } finally {
    reply.resolve(commit());
    await f.close();
  }
}, 15_000);

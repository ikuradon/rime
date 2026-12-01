// oxlint-disable import/max-dependencies -- verify release across transport, worker and durable mailbox
/* oxlint-disable vitest/no-conditional-in-test, eslint/max-lines-per-function -- 後始末の release の試験 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ServerClock } from "./clock.ts";
import { ClockedApi } from "./clocked-api.ts";
import { job, jobId, setup } from "./handler-support.ts";
import { RELEASE_MS, gatedFetch } from "./transport.ts";
import { ApprovalMailbox } from "./approval-mailbox.ts";
import { mockConnection, freshFactory, hex, tab } from "../storage/test-support.ts";
import { seedCurrentAccount } from "../storage/test-job-support.ts";
import { openApprovalMailbox } from "../ui/confirm-mailbox.ts";
import { ConfirmController } from "../ui/confirm.ts";
import { ids, request } from "../ui/confirm-support.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const origin = "https://rime.example";

const urlOf = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

/** 通信を記録する fake。renew は応答せず signal の abort で失敗し、release は answer に従う。 */
function server(answerRelease: boolean, seen: string[]): typeof fetch {
  return (input, init) => {
    const path = new URL(urlOf(input)).pathname;
    seen.push(path);
    if (path.endsWith("/release") && answerRelease) {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  };
}

/** 署名器と同じ形の後始末: 進行中の通信が失敗したら、リースを release してから戻る。 */
function signerLike(api: ClockedApi, startCleanup?: Promise<void>) {
  return async () => {
    try {
      await api.request("POST", `/v1/jobs/${jobId}/renew`, {});
    } catch {
      // 後始末の開始が遅れる（signal 非対応の待ち。実 Signer の claim 後の持ち分の読込など）。
      await startCleanup;
      await api.request("POST", `/v1/jobs/${jobId}/release`, {}).catch(() => {});
    }
    return { kind: "released" } as const;
  };
}

function build(answerRelease: boolean, seen: string[], startCleanup?: Promise<void>) {
  const clock = new ServerClock();
  clock.set(1000, Date.now());
  const env: ReturnType<typeof setup> = setup({
    now: 1000,
    session: (hooks) => {
      const wire = server(answerRelease, seen);
      const logged: typeof fetch = (input, init) => {
        env.log.push(`wire:${new URL(urlOf(input)).pathname.split("/").at(-1) ?? ""}`);
        return wire(input, init);
      };
      const api = new ClockedApi(
        clock,
        origin,
        1,
        { publicKey: "11".repeat(32), signRequest: () => "test authorization" },
        gatedFetch(hooks.signal, hooks.releaseSignal, logged),
        origin,
        jobId,
      );
      return { handlePush: signerLike(api, startCleanup) };
    },
  });
  return env;
}

describe("the cleanup release after the job signal is aborted (L19, gate 4)", () => {
  it("is delivered to the server after the end notice and before the unlock", async () => {
    const seen: string[] = [];
    const env = build(true, seen);
    const running = env.handler.handle(job);
    await vi.advanceTimersByTimeAsync(0);
    env.clock.now = 2000;
    await vi.advanceTimersByTimeAsync(1_000_000);
    await running;
    expect(seen).toEqual([`/v1/jobs/${jobId}/renew`, `/v1/jobs/${jobId}/release`]);
    // 状態表 U6・U7: 終了の通知 → 後始末（release）→ ロックを放す。
    const release = env.log.indexOf("wire:release");
    expect(release).toBeGreaterThan(env.log.indexOf("channel:approval.closed"));
    expect(release).toBeLessThan(env.log.indexOf("unlock"));
    expect(env.free()).toBe(true);
  });

  it("gives up after the bound when the release itself hangs, and leaves the rest to the lease expiry", async () => {
    const seen: string[] = [];
    const env = build(false, seen);
    const running = env.handler.handle(job);
    await vi.advanceTimersByTimeAsync(0);
    env.clock.now = 2000;
    await vi.advanceTimersByTimeAsync(1_000_000);
    expect(env.free()).toBe(false);
    await vi.advanceTimersByTimeAsync(RELEASE_MS + 1);
    await running;
    expect(env.approval.map((m) => m.type)).toEqual(["approval.closed"]);
    expect(env.free()).toBe(true);
  });

  it("U13: a cleanup that starts after the lock was released sends nothing (no release, no message)", async () => {
    const seen: string[] = [];
    const late = Promise.withResolvers<void>();
    const env = build(true, seen, late.promise);
    const running = env.handler.handle(job);
    await vi.advanceTimersByTimeAsync(0);
    env.clock.now = 2000;
    await vi.advanceTimersByTimeAsync(1_000_000);
    await vi.advanceTimersByTimeAsync(RELEASE_MS + 1);
    await running;
    expect(env.free()).toBe(true);
    const afterUnlock = env.log.length;
    // 所有期間が終わって（ロックを放した）あとに、遅れた後始末がやっと動き出す。
    late.resolve();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(seen).toEqual([`/v1/jobs/${jobId}/renew`]);
    // session.close は端末鍵のハンドルを放すだけで、送信ではない。
    expect(env.log.slice(afterUnlock).filter((entry) => entry !== "close")).toEqual([]);
    expect(env.approval.map((m) => m.type)).toEqual(["approval.closed"]);
  });

  it("U6: the signer fails first (renew lease_lost) and its release hangs: the same 5 s tenure ends, the lock is freed and the next push claims again", async () => {
    const seen: string[] = [];
    const clock = new ServerClock();
    clock.set(1000, Date.now());
    const wire: typeof fetch = (input, init) => {
      const path = new URL(urlOf(input)).pathname;
      seen.push(path);
      if (path.endsWith("/renew")) {
        return Promise.resolve(Response.json({ error: { code: "lease_lost" } }, { status: 409 }));
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      });
    };
    const env: ReturnType<typeof setup> = setup({
      now: 1000,
      session: (hooks) => {
        const api = new ClockedApi(
          clock,
          origin,
          1,
          { publicKey: "11".repeat(32), signRequest: () => "test authorization" },
          gatedFetch(hooks.signal, hooks.releaseSignal, wire, hooks.onRelease),
          origin,
          jobId,
        );
        return { handlePush: signerLike(api) };
      },
    });
    const first = env.handler.handle(job);
    await vi.advanceTimersByTimeAsync(0);
    expect(env.free()).toBe(false);
    await vi.advanceTimersByTimeAsync(RELEASE_MS - 1);
    expect(env.free()).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    await first;
    expect(env.free()).toBe(true);
    expect(env.approval.map((m) => m.type)).toEqual(["approval.released"]);
    // 次の再配送の push は捨てられず、claim し直せる。
    const again = env.handler.handle(job);
    await vi.advanceTimersByTimeAsync(RELEASE_MS + 10);
    await again;
    expect(seen.filter((path) => path.endsWith("/renew"))).toHaveLength(2);
  });
});

it("an IDB finish queued near the end of release cannot hold the lock past the same five seconds", async () => {
  const mailbox = new ApprovalMailbox(mockConnection(() => new Promise(() => {})));
  const end = vi.spyOn(mailbox, "end").mockImplementation(() => new Promise(() => {}));
  const env = setup({
    mailbox,
    session: ({ onRelease }) => ({
      handlePush: async () => {
        onRelease?.();
        await new Promise<void>((resolve) => {
          setTimeout(resolve, RELEASE_MS - 100);
        });
        return { kind: "released" };
      },
    }),
  });
  const running = env.handler.handle(job);
  await vi.advanceTimersByTimeAsync(RELEASE_MS - 1);
  expect(end).toHaveBeenCalledTimes(1);
  const signal = end.mock.calls[0]?.[2];
  expect(signal?.aborted).toBe(false);
  expect(env.free()).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(signal?.aborted).toBe(true);
  expect(env.free()).toBe(true);
  await running;
  expect(env.approval.map((entry) => entry.type)).toEqual(["approval.released"]);
});

it("U6: a release that starts first and times out closes the durable form before unlocking", async () => {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const factory = freshFactory();
  const workerDb = tab(factory);
  const pageDb = tab(factory);
  await seedCurrentAccount(workerDb, hex(7), ids.accountId);
  const mailbox = new ApprovalMailbox(workerDb);
  const pageMailbox = new ApprovalMailbox(pageDb);
  const allowRelease = Promise.withResolvers<void>();
  const ask = new AbortController();
  const env = setup({
    mailbox,
    bindMailbox: true,
    session: (hooks) => ({
      handlePush: async () => {
        void hooks.approve(request, ask.signal);
        await allowRelease.promise;
        ask.abort();
        const transport = gatedFetch(
          hooks.signal,
          hooks.releaseSignal,
          server(false, []),
          hooks.onRelease,
        );
        await transport(origin + "/release").catch(() => {});
        return { kind: "released" };
      },
    }),
  });
  const end = mailbox.end.bind(mailbox);
  vi.spyOn(mailbox, "end").mockImplementation(async (...args) => {
    await end(...args);
    env.log.push("mailbox:released");
  });
  const page = new ConfirmController(
    { ...ids, deadline: request.deadline },
    {
      channel: openApprovalMailbox(pageDb, ids),
      now: () => env.clock.now,
      outcome: () => Promise.resolve("open"),
    },
    () => {},
  );
  try {
    const running = env.handler.handle(job);
    page.start();
    await vi.waitFor(() => {
      expect(page.state.phase).toBe("ready");
    });
    allowRelease.resolve();
    await vi.advanceTimersByTimeAsync(RELEASE_MS - 2000 + 1);
    await vi.waitFor(
      () => {
        expect(env.log).toContain("mailbox:released");
      },
      { interval: 10 },
    );
    await vi.advanceTimersByTimeAsync(2000);
    await running;
    const released = await pageMailbox.read(ids, 0);
    expect(released?.type).toBe("approval.released");
    expect(env.log.indexOf("mailbox:released")).toBeGreaterThan(-1);
    expect(env.log.indexOf("mailbox:released")).toBeLessThan(env.log.indexOf("unlock"));
    await vi.waitFor(() => {
      expect(page.state.phase).toBe("waiting");
    });
  } finally {
    page.stop();
    workerDb.close();
    pageDb.close();
  }
});

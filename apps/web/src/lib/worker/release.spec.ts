/* oxlint-disable eslint/max-lines-per-function -- 後始末の release の試験 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ServerClock } from "./clock.ts";
import { ClockedApi } from "./clocked-api.ts";
import { job, jobId, setup } from "./handler-support.ts";
import { RELEASE_MS, gatedFetch } from "./transport.ts";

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
  it("is delivered to the server before the notice and the unlock", async () => {
    const seen: string[] = [];
    const env = build(true, seen);
    const running = env.handler.handle(job);
    await vi.advanceTimersByTimeAsync(0);
    env.clock.now = 2000;
    await vi.advanceTimersByTimeAsync(1_000_000);
    await running;
    expect(seen).toEqual([`/v1/jobs/${jobId}/renew`, `/v1/jobs/${jobId}/release`]);
    const release = env.log.indexOf("wire:release");
    expect(release).toBeGreaterThan(-1);
    expect(release).toBeLessThan(env.log.indexOf("channel:approval.closed"));
    expect(env.log.indexOf("channel:approval.closed")).toBeLessThan(env.log.indexOf("unlock"));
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
});

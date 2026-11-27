/* oxlint-disable eslint/max-lines-per-function -- 試験のまとまり */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ServerClock } from "./clock.ts";
import { boundedSync } from "./clock-sync.ts";
import { accountId, job, setup } from "./handler-support.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const reply = (serverTime: number) =>
  Response.json({
    api_version: 1,
    server_time: serverTime,
    server_version: "x",
    vapid_public_key: "k",
    relay_url: "wss://r",
    registration: "open",
  });

describe("boundedSync: the limit covers the WASM initialization too (L19)", () => {
  it("gives up after the limit even when the runtime (WASM) is still loading", async () => {
    const clock = new ServerClock();
    const result = boundedSync(clock, () => Promise.withResolvers<never>().promise, 3000);
    await vi.advanceTimersByTimeAsync(2999);
    let settled = false;
    void result.then(() => {
      settled = true;
      return settled;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe(false);
    expect(clock.known).toBe(false);
  });

  it("syncs when the runtime is ready in time", async () => {
    const clock = new ServerClock();
    const server = Math.floor(Date.now() / 1000) + 100;
    const ok = await boundedSync(
      clock,
      () =>
        Promise.resolve({
          origin: "https://rime.example",
          transport: () => Promise.resolve(reply(server)),
        }),
      3000,
    );
    expect(ok).toBe(true);
    expect(Math.abs(clock.now() - server)).toBeLessThanOrEqual(1);
  });

  it("a slow WASM start then lets the job proceed on the elapsed-time frame, not cut early", async () => {
    const clock = new ServerClock();
    const slow = boundedSync(clock, () => Promise.withResolvers<never>().promise, 3000);
    const answer = Promise.withResolvers<{ kind: "completed"; eventId: string }>();
    let signal: AbortSignal | undefined;
    const env = setup({
      now: 9999,
      session: (hooks) => {
        signal = hooks.signal;
        return { handlePush: () => answer.promise };
      },
    });
    // 時刻の取得が上限で false になったあと（clockKnown: false 相当）の処理。
    const synced = slow.then((known) =>
      env.handler.handle({ ...job, account_id: accountId }).then(() => known),
    );
    await vi.advanceTimersByTimeAsync(3000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(signal?.aborted).not.toBe(true);
    answer.resolve({ kind: "completed", eventId: "e" });
    await expect(synced).resolves.toBe(false);
  });
});

/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-assignment, typescript/no-unsafe-type-assertion -- 状態表（docs/architecture.md 5 章）の遷移ごとの試験 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { Approval, ApprovalRequest } from "../ui/confirm-contract.ts";
import { jobTag } from "./notice.ts";
import { RELEASE_MS } from "./transport.ts";
import { accountId, job, jobId, setup, decideFor } from "./handler-support.ts";

const request: ApprovalRequest = {
  accountId,
  jobId,
  client: "cc".repeat(32),
  deadline: 1500,
  request: {
    metadata: { name: "Secret Client", url: null, image: null },
    requestedPermissions: null,
  },
};
const allow = {
  kind: "allow",
  permissions: { methods: ["sign_event"], kinds: [{ from: 1, to: 1 }] },
};
const get = { type: "approval.get", accountId, jobId };
const types = (log: string[]): string[] => log.filter((entry) => entry.startsWith("channel:"));
const tick = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** ask に入り、判断を待つ署名器。decided に受け取った判断を溜める。 */
function asking(then: "complete" | "release" | "ignore" | "throw" = "complete") {
  const decided: Approval[] = [];
  const session = (hooks: {
    approve: (n: ApprovalRequest, s: AbortSignal) => Promise<Approval>;
    signal: AbortSignal;
  }) => ({
    handlePush: async () => {
      const controller = new AbortController();
      const waiting = hooks.approve(request, controller.signal);
      if (then === "complete") {
        decided.push(await waiting);
        controller.abort();
        return { kind: "completed", eventId: "e" } as const;
      }
      await tick();
      controller.abort();
      if (then === "throw") throw new Error("storage");
      return { kind: then === "release" ? "released" : "ignored" } as const;
    },
  });
  return { decided, session };
}

describe("T6: the lease ended while the job is open", () => {
  it("sends released before the lock is released, and none after", async () => {
    const flow = asking("release");
    const env = setup({ session: flow.session });
    await env.handler.handle(job);
    expect(types(env.log).at(-1)).toBe("channel:approval.released");
    expect(env.log.indexOf("channel:approval.released")).toBeLessThan(env.log.indexOf("unlock"));
    expect(env.log.slice(env.log.indexOf("unlock")).some((e) => e.startsWith("channel:"))).toBe(
      false,
    );
    expect(env.closed).toEqual([]);
    expect(env.handler.hub.has(accountId, jobId)).toBe(false);
  });

  it("sends nothing after the lock is released: a late get / decide gets no reply (T13, review 1)", async () => {
    const flow = asking("release");
    const env = setup({ session: flow.session });
    await env.handler.handle(job);
    env.approval.length = 0;
    env.handler.receiveApproval(get);
    env.handler.receiveApproval(decideFor(env, allow));
    expect(env.approval).toEqual([]);
    expect(flow.decided).toEqual([]);
  });

  it("a signer that aborts a pre-aborted wait leaves no pending behind (review 1)", async () => {
    const env = setup({
      session: (hooks) => ({
        handlePush: () => {
          const aborted = AbortSignal.abort();
          void hooks.approve(request, aborted);
          return Promise.resolve({ kind: "released" });
        },
      }),
    });
    await env.handler.handle(job);
    env.approval.length = 0;
    env.handler.receiveApproval(decideFor(env, allow));
    expect(env.approval).toEqual([]);
    expect(env.handler.hub.has(accountId, jobId)).toBe(false);
  });
});

describe("T7: the job ended", () => {
  it("past the deadline: closed{expired} before the unlock", async () => {
    const env = setup({
      now: 1999,
      session: () => ({
        handlePush: () => {
          env.clock.now = 2000;
          return Promise.resolve({ kind: "ignored" });
        },
      }),
    });
    await env.handler.handle(job);
    expect(env.approval).toEqual([
      { type: "approval.closed", accountId, jobId, reason: "expired" },
    ]);
    expect(env.log.indexOf("channel:approval.closed")).toBeLessThan(env.log.indexOf("unlock"));
    expect(env.closed).toEqual([jobTag(accountId, jobId)]);
  });

  it("the deadline frees the lock even when the signer is stuck, and aborts its requests (review 6)", async () => {
    let signal: AbortSignal | undefined;
    const env = setup({
      now: 1990,
      session: (hooks) => {
        signal = hooks.signal;
        return { handlePush: () => new Promise(() => {}) };
      },
    });
    const running = env.handler.handle(job);
    await tick();
    expect(env.free()).toBe(false);
    env.clock.now = 2000;
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(RELEASE_MS + 1);
    await running;
    expect(signal?.aborted).toBe(true);
    expect(env.approval).toEqual([
      { type: "approval.closed", accountId, jobId, reason: "expired" },
    ]);
    expect(env.free()).toBe(true);
    // 解放後に遅れて届いた問い合わせには答えない。
    env.approval.length = 0;
    env.handler.receiveApproval(get);
    expect(env.approval).toEqual([]);
  });
});

describe("clock and signer-side expiry (review 4)", () => {
  it("does not drop a push as expired while the clock is not synced with the server", async () => {
    const env = setup({ now: 2500, clockKnown: false });
    await env.handler.handle(job);
    expect(env.lockNames).toHaveLength(1);
  });

  it("with no server time, a claim in flight is not cut before the server answers, however far the device clock is ahead", async () => {
    let signal: AbortSignal | undefined;
    const answer = Promise.withResolvers<{ kind: "completed"; eventId: string }>();
    const env = setup({
      now: 9999,
      clockKnown: false,
      session: (hooks) => {
        signal = hooks.signal;
        return { handlePush: () => answer.promise };
      },
    });
    const running = env.handler.handle(job);
    await tick();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(signal?.aborted).toBe(false);
    answer.resolve({ kind: "completed", eventId: "e" });
    await running;
    expect(env.approval).toEqual([
      { type: "approval.closed", accountId, jobId, reason: "decided" },
    ]);
  });

  it("with no server time, a stuck request is cut by an elapsed-time frame (released), never as expired", async () => {
    const env = setup({
      now: 9999,
      clockKnown: false,
      session: () => ({ handlePush: () => Promise.withResolvers<never>().promise }),
    });
    const running = env.handler.handle(job);
    await tick();
    await vi.advanceTimersByTimeAsync(61_000);
    await vi.advanceTimersByTimeAsync(RELEASE_MS + 1);
    await running;
    expect(env.approval).toEqual([
      { type: "approval.released", accountId, jobId, attempt: expect.any(String) },
    ]);
    expect(env.free()).toBe(true);
  });

  it("does not finalize expired from the device clock alone when the signer left", async () => {
    const env = setup({
      now: 1000,
      clockKnown: false,
      session: () => ({
        handlePush: () => {
          env.clock.now = 2500;
          return Promise.resolve({ kind: "ignored" });
        },
      }),
    });
    await env.handler.handle(job);
    expect(env.approval).toEqual([
      { type: "approval.released", accountId, jobId, attempt: expect.any(String) },
    ]);
  });

  it("cuts a stuck renew at the signer's earlier ask deadline and tells released (the job continues)", async () => {
    let signal: AbortSignal | undefined;
    const env = setup({
      now: 1000,
      session: (hooks) => {
        signal = hooks.signal;
        return {
          handlePush: () => {
            void hooks.approve(request, new AbortController().signal);
            return Promise.withResolvers<never>().promise;
          },
        };
      },
    });
    const running = env.handler.handle(job);
    await tick();
    env.clock.now = 1500;
    await vi.advanceTimersByTimeAsync(500_000);
    await vi.advanceTimersByTimeAsync(RELEASE_MS + 1);
    await running;
    expect(signal?.aborted).toBe(true);
    expect(env.approval.at(-1)).toEqual({
      type: "approval.released",
      accountId,
      jobId,
      attempt: expect.any(String),
    });
    expect(env.free()).toBe(true);
  });
});

describe("T8/T9: the signer died or the page decided after the SW was gone", () => {
  it("a crashing signer still tells the page released and frees the lock", async () => {
    const flow = asking("throw");
    const env = setup({ session: flow.session });
    await env.handler.handle(job);
    expect(env.reports).toContain("job");
    expect(types(env.log).at(-1)).toBe("channel:approval.released");
    expect(env.free()).toBe(true);
  });

  it("a failing session open also frees the lock with released", async () => {
    const env = setup({
      session: () => {
        throw new Error("no wasm");
      },
    });
    await env.handler.handle(job);
    expect(types(env.log)).toEqual(["channel:approval.released"]);
    expect(env.free()).toBe(true);
  });
});

describe("T14/T16: late pushes and the deadline", () => {
  it("a push after the deadline shows a notice but does not open the job", async () => {
    const env = setup({ now: 2000 });
    await env.handler.handle(job);
    expect(env.log).toEqual(["show"]);
    expect(env.lockNames).toEqual([]);
  });

  it("a decide that arrives at the deadline is not accepted and sends nothing by itself", async () => {
    const flow = asking("release");
    const env = setup({ session: flow.session });
    const running = env.handler.handle(job);
    await tick();
    env.clock.now = 1500;
    env.approval.length = 0;
    env.handler.receiveApproval(decideFor(env, allow));
    expect(env.approval).toEqual([]);
    await running;
    expect(env.approval).toEqual([
      { type: "approval.released", accountId, jobId, attempt: expect.any(String) },
    ]);
  });

  it("the page holding the lock means the SW sends nothing about the job", async () => {
    const env = setup({ locked: true });
    await env.handler.handle(job);
    expect(types(env.log)).toEqual([]);
    env.handler.receiveApproval(get);
    env.handler.receiveApproval(decideFor(env, allow));
    expect(env.approval).toEqual([]);
  });
});

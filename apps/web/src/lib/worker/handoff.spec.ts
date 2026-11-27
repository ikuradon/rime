/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-assignment, typescript/no-unsafe-type-assertion -- 状態表（docs/architecture.md 5 章）の遷移ごとの試験 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { Approval, ApprovalRequest } from "../ui/confirm-contract.ts";
import { NOTICE_ASK, NOTICE_JOB, jobTag } from "./notice.ts";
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

describe("T1: a push opens the job", () => {
  it("notice first, then the lock, then the signer", async () => {
    const env = setup();
    await env.handler.handle(job);
    expect(env.log.slice(0, 3)).toEqual(["show", "lock", "open"]);
    expect(env.shown[0]?.options.body).toBe(NOTICE_JOB);
  });
});

describe("T3: automatic decision", () => {
  it("completes, tells the page closed{decided} before the lock is released, then clears the notice", async () => {
    const env = setup({
      session: () => ({ handlePush: () => Promise.resolve({ kind: "completed", eventId: "e" }) }),
    });
    await env.handler.handle(job);
    expect(types(env.log)).toEqual(["channel:approval.closed"]);
    expect(env.approval).toEqual([
      { type: "approval.closed", accountId, jobId, reason: "decided" },
    ]);
    expect(env.log.indexOf("channel:approval.closed")).toBeLessThan(env.log.indexOf("unlock"));
    expect(env.closed).toEqual([jobTag(accountId, jobId)]);
    expect(env.free()).toBe(true);
  });
});

describe("T4: ask", () => {
  it("shows the confirm notice and gives the detail to the page", async () => {
    const env = setup();
    const flow = asking();
    const again = setup({ session: flow.session });
    const running = again.handler.handle(job);
    await tick();
    expect(again.shown.at(-1)?.options).toMatchObject({
      body: NOTICE_ASK,
      requireInteraction: true,
    });
    expect(JSON.stringify(again.shown)).not.toContain("Secret Client");
    again.handler.receiveApproval(get);
    expect(again.approval.at(-1)).toEqual({
      type: "approval.pending",
      request,
      attempt: expect.any(String),
    });
    again.handler.receiveApproval(decideFor(again, { kind: "deny" }));
    await running;
    expect(env.free()).toBe(true);
  });

  it("a repeated push while waiting keeps the confirm notice", async () => {
    const flow = asking();
    const env = setup({ session: flow.session });
    const running = env.handler.handle(job);
    await tick();
    await env.handler.handle(job);
    expect(env.shown.at(-1)?.options).toMatchObject({ body: NOTICE_ASK, requireInteraction: true });
    env.handler.receiveApproval(decideFor(env, { kind: "deny" }));
    await running;
  });
});

describe("T5: decide", () => {
  it("accepts once, resolves approve once, then closed{decided} before the unlock", async () => {
    const flow = asking();
    const env = setup({ session: flow.session });
    const running = env.handler.handle(job);
    await tick();
    env.handler.receiveApproval(decideFor(env, allow));
    env.handler.receiveApproval(decideFor(env, { kind: "deny" }));
    await running;
    expect(flow.decided).toEqual([allow]);
    expect(types(env.log).filter((t) => t === "channel:approval.accepted")).toHaveLength(1);
    expect(types(env.log).at(-1)).toBe("channel:approval.closed");
    expect(env.log.indexOf("channel:approval.closed")).toBeLessThan(env.log.indexOf("unlock"));
    expect(env.free()).toBe(true);
  });

  it("ignores an invalid decision, then still accepts a valid one", async () => {
    const flow = asking();
    const env = setup({ session: flow.session });
    const running = env.handler.handle(job);
    await tick();
    env.handler.receiveApproval(
      decideFor(env, { kind: "allow", permissions: { methods: ["rm"], kinds: [] } }),
    );
    env.handler.receiveApproval(
      decideFor(env, { kind: "allow", permissions: { methods: [], kinds: [{ from: 9, to: 1 }] } }),
    );
    expect(types(env.log)).toEqual(["channel:approval.pending"]);
    env.handler.receiveApproval(decideFor(env, allow));
    await running;
    expect(flow.decided).toEqual([allow]);
  });

  it("refuses a decision after the deadline", async () => {
    const flow = asking("release");
    const env = setup({ session: flow.session, now: 1500 });
    const running = env.handler.handle(job);
    await tick();
    env.handler.receiveApproval(decideFor(env, allow));
    await running;
    expect(env.approval.some((m) => m.type === "approval.accepted")).toBe(false);
  });
});

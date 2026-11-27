/* oxlint-disable eslint/max-lines-per-function -- 状態表（docs/architecture.md 5 章）の遷移ごとの試験 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { Approval, ApprovalRequest } from "../ui/confirm-contract.ts";
import { RELEASE_MS } from "./transport.ts";
import { accountId, job, jobId, setup } from "./handler-support.ts";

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
const decide = (approval: unknown) => ({ type: "approval.decide", accountId, jobId, approval });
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

/** 署名器の ask の期限が来ても署名器が止まったまま（保留した renew）で、その後に decide が遅れて届く。 */
async function stuckAsk(askDeadline: number) {
  const env = setup({
    now: 1000,
    session: (hooks) => ({
      handlePush: () => {
        void hooks.approve({ ...request, deadline: askDeadline }, new AbortController().signal);
        return Promise.withResolvers<never>().promise;
      },
    }),
  });
  const running = env.handler.handle(job);
  await tick();
  env.clock.now = askDeadline;
  await vi.advanceTimersByTimeAsync((askDeadline - 1000) * 1000);
  // 止まった署名器の後始末（release の上限）を待ってから、ロックと通知が決まる。
  await vi.advanceTimersByTimeAsync(RELEASE_MS + 1);
  env.handler.receiveApproval(decide(allow));
  await running;
  return env;
}

describe("the ask deadline and the job deadline (L19)", () => {
  it("an ask deadline earlier than the job deadline ends the wait only: one released, a late decide changes nothing", async () => {
    const env = await stuckAsk(1500);
    expect(env.approval.map((m) => m.type)).toEqual(["approval.pending", "approval.released"]);
    expect(env.free()).toBe(true);
  });

  it("closed{expired} comes only from the job deadline: one closed, a late decide changes nothing", async () => {
    const env = await stuckAsk(2000);
    expect(env.approval.map((m) => m.type)).toEqual(["approval.pending", "approval.closed"]);
    expect(env.approval.at(-1)).toMatchObject({ reason: "expired" });
  });

  it("a decide delivered one tick before the ask deadline is accepted exactly once", async () => {
    const flow = asking("complete");
    const env = setup({ session: flow.session, now: 1000 });
    const running = env.handler.handle(job);
    await tick();
    env.clock.now = 1499;
    env.handler.receiveApproval(decide(allow));
    await running;
    expect(env.approval.map((m) => m.type)).toEqual([
      "approval.pending",
      "approval.accepted",
      "approval.closed",
    ]);
  });
});

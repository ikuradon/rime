/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-assignment, typescript/no-unsafe-type-assertion -- 古い試行のコールバックの試験 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { ApprovalRequest } from "../ui/confirm-contract.ts";
import { accountId, decideFor, job, jobId, setup } from "./handler-support.ts";
import type { SessionHooks } from "./handler.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const request: ApprovalRequest = {
  accountId,
  jobId,
  client: "cc".repeat(32),
  deadline: 1500,
  request: { metadata: null, requestedPermissions: null },
};
const tick = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0);
};

describe("U13: a callback of a finished attempt cannot touch the attempt that now holds the job", () => {
  it("a late approve from attempt A (tenure ended) is refused while attempt B owns the job; B's decision is still accepted", async () => {
    const hooksOf: SessionHooks[] = [];
    const decided: unknown[] = [];
    let attempt = 0;
    // 試行 A は止まったまま。試行 B だけが判断を受け取って完了する。
    const handlers = [
      (hooks: SessionHooks) => {
        void hooks.approve(request, new AbortController().signal);
        return Promise.withResolvers<never>().promise;
      },
      async (hooks: SessionHooks) => {
        decided.push(await hooks.approve(request, new AbortController().signal));
        return { kind: "completed", eventId: "e" } as const;
      },
    ];
    const env = setup({
      now: 1000,
      session: (hooks) => {
        hooksOf.push(hooks);
        attempt += 1;
        const mine = attempt;
        return {
          handlePush: () => (handlers[mine - 1] as (typeof handlers)[number])(hooks),
        };
      },
    });
    // 試行 A: 確認を出し、ask の期限（1500）で待ちが終わって released、ロックを放す。A のコールバックは残る。
    const a = env.handler.handle(job);
    await tick();
    env.clock.now = 1500;
    await vi.advanceTimersByTimeAsync(500_000);
    await vi.advanceTimersByTimeAsync(6000);
    await a;
    expect(env.free()).toBe(true);
    // 試行 B（再配送）: 新しい attempt の pending を出して判断を待つ。
    env.clock.now = 1000;
    const b = env.handler.handle(job);
    await tick();
    const pendingOfB = env.approval.findLast((m) => m.type === "approval.pending");
    expect(pendingOfB).toBeDefined();
    const before = env.approval.length;
    // A の古い approve が、B が同じジョブを持っている間に復帰する。
    void hooksOf[0]?.approve(request, new AbortController().signal);
    await tick();
    expect(env.approval).toHaveLength(before);
    expect(env.approval.findLast((m) => m.type === "approval.pending")).toBe(pendingOfB);
    // B の attempt への判断は、そのまま受理される。
    env.handler.receiveApproval(decideFor(env, { kind: "deny" }));
    await tick();
    await b;
    expect(decided).toEqual([{ kind: "deny" }]);
    expect(env.approval.some((m) => m.type === "approval.accepted")).toBe(true);
    expect(env.free()).toBe(true);
  });

  it("a late approve after its own tenure ended, with no new attempt, sends nothing", async () => {
    const hooksOf: SessionHooks[] = [];
    const env = setup({
      now: 1000,
      session: (hooks) => {
        hooksOf.push(hooks);
        return { handlePush: () => Promise.resolve({ kind: "completed", eventId: "e" }) };
      },
    });
    await env.handler.handle(job);
    const before = env.approval.length;
    void hooksOf[0]?.approve(request, new AbortController().signal);
    await tick();
    expect(env.approval).toHaveLength(before);
  });
});

import type { JobClaim } from "@rime/api-types";
import { describe, expect, test, vi } from "vite-plus/test";
import { ask } from "../signer/approval.ts";
import type { SignerOptions } from "../signer/index.ts";
import type { Jobs } from "../signer/jobs.ts";
import { accountId, jobId, request, setup } from "./confirm-support.ts";

/** 実物の ask をつないで、判断のあとの abort と離脱・SW の停止を確かめる。 */
function realAsk(clock: { now: number }, steps: string[]) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- partial fake of Jobs
  const jobs = {
    step: (_id: string, body: { step: string; lease: unknown }) => {
      steps.push(body.step);
      return Promise.resolve({ lease: body.lease });
    },
  } as unknown as Jobs;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- partial fake of a claim
  const job = {
    job_id: jobId,
    deadline: 5000,
    lease: { lease_id: "11".repeat(32), fence: 1, expires_at: 5000 },
  } as unknown as JobClaim;
  return (approve: Parameters<typeof ask>[1]["approve"]) =>
    ask(
      jobs,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- partial fake of the options
      { api: { now: () => clock.now }, approve, accountId } as unknown as SignerOptions,
      job,
      request.client,
      request.request,
    );
}

describe("page processing with the real ask", () => {
  test("a decision followed by ask's own abort ends as done, not expired", async () => {
    const clock = { now: 1000 };
    const run = realAsk(clock, []);
    const { controller, states } = setup({
      held: false,
      now: () => clock.now,
      takeOver: async (approve) => {
        await run(approve);
        return "completed";
      },
    });
    const running = controller.start();
    await vi.waitFor(() => {
      expect(controller.state.phase).toBe("ready");
    });
    controller.decide({ kind: "deny" });
    await running;
    expect(states.map((state) => state.phase)).toEqual(["ready", "sending", "done"]);
  });

  test("leaving the page rejects the wait so the signer releases the job", async () => {
    const clock = { now: 1000 };
    const run = realAsk(clock, []);
    const outcomes: string[] = [];
    const { controller } = setup({
      held: false,
      now: () => clock.now,
      takeOver: async (approve) => {
        try {
          await run(approve);
        } catch (error) {
          outcomes.push(String(error));
          throw error;
        }
        return "completed";
      },
    });
    const running = controller.start();
    await vi.waitFor(() => {
      expect(controller.state.phase).toBe("ready");
    });
    controller.stop();
    await running;
    expect(outcomes).toEqual(["Error: left"]);
  });
});

describe("a service worker that stops", () => {
  test("keeps retrying the lock and takes over after details arrived", async () => {
    let held = true;
    const taken: string[] = [];
    const { channel, controller, states } = setup({
      held: () => held,
      takeOver: async (approve) => {
        taken.push("page");
        await approve(request, new AbortController().signal);
        return "completed";
      },
    });
    const running = controller.start();
    await vi.waitFor(() => {
      expect(channel.sent.length).toBeGreaterThan(0);
    });
    channel.emit({ type: "approval.pending", request });
    expect(controller.state).toMatchObject({ phase: "ready", via: "sw" });
    held = false;
    await vi.waitFor(() => {
      expect(controller.state).toMatchObject({ phase: "ready", via: "page" });
    });
    expect(taken).toEqual(["page"]);
    // ロックを取ったあとに、SW が送った同じジョブの通知が遅れて届いても、ページの処理は変わらない。
    channel.emit({ type: "approval.closed", accountId, jobId, reason: "unknown" });
    channel.emit({ type: "approval.accepted", accountId, jobId });
    channel.emit({ type: "approval.pending", request });
    expect(controller.state).toMatchObject({ phase: "ready", via: "page" });
    controller.decide({ kind: "deny" });
    await running;
    expect(states.at(-1)).toEqual({ phase: "done", decision: "finished" });
  });
});

describe("messages and deadlines", () => {
  test("ignores incomplete, mismatched or out-of-state messages", async () => {
    const { channel, controller } = setup({ held: true });
    const running = controller.start();
    await vi.waitFor(() => {
      expect(channel.sent.length).toBeGreaterThan(0);
    });
    const bad: unknown[] = [
      { type: "approval.pending" },
      { type: "approval.pending", request: { accountId, jobId } },
      { type: "approval.pending", request: { ...request, client: "nope" } },
      { type: "approval.pending", request: { ...request, deadline: "soon" } },
      { type: "approval.accepted" },
      { type: "approval.accepted", accountId, jobId },
      { type: "approval.closed", accountId, jobId, reason: "bogus" },
      { type: "approval.closed", jobId },
      "text",
      null,
    ];
    for (const message of bad) {
      channel.emitRaw(message);
      expect(controller.state).toEqual({ phase: "looking" });
    }
    controller.stop();
    await running;
  });

  test("an earlier ask deadline is only the SW form's deadline: the form is dropped and the job stays open (L19)", async () => {
    const clock = { now: 1000 };
    const { channel, controller } = setup({ held: true, now: () => clock.now });
    const running = controller.start();
    await vi.waitFor(() => {
      expect(channel.sent.length).toBeGreaterThan(0);
    });
    channel.emit({ type: "approval.pending", request: { ...request, deadline: 1100 } });
    expect(controller.effectiveDeadline).toBe(1100);
    clock.now = 1101;
    controller.decide({ kind: "deny" });
    expect(controller.state).toEqual({ phase: "looking" });
    expect(controller.effectiveDeadline).toBe(request.deadline);
    controller.stop();
    await running;
  });

  test("L19: ask deadline passes -> released -> the page takes the lock before the job deadline and processes", async () => {
    const clock = { now: 1000 };
    let held = true;
    const taken: number[] = [];
    const { channel, controller } = setup({
      held: () => held,
      now: () => clock.now,
      takeOver: async (approve) => {
        taken.push(clock.now);
        await approve({ ...request, deadline: request.deadline }, new AbortController().signal);
        return "completed";
      },
    });
    const running = controller.start();
    await vi.waitFor(() => {
      expect(channel.sent.length).toBeGreaterThan(0);
    });
    channel.emit({ type: "approval.pending", request: { ...request, deadline: 1100 } });
    clock.now = 1101; // ask の期限（SW のフォーム）が過ぎる。ジョブの締め切り（2000）はまだ先。
    channel.emit({ type: "approval.released", accountId, jobId });
    expect(controller.state).toEqual({ phase: "looking" });
    held = false;
    await vi.waitFor(() => {
      expect(controller.state).toMatchObject({ phase: "ready", via: "page" });
    });
    expect(taken).toEqual([1101]);
    controller.stop();
    await running;
  });

  test("L19: without any message, the form expires by itself and the page can still take over", async () => {
    const clock = { now: 1000 };
    let held = true;
    const { channel, controller } = setup({
      held: () => held,
      now: () => clock.now,
      takeOver: async (approve) => {
        await approve(request, new AbortController().signal);
        return "completed";
      },
    });
    const running = controller.start();
    await vi.waitFor(() => {
      expect(channel.sent.length).toBeGreaterThan(0);
    });
    channel.emit({ type: "approval.pending", request: { ...request, deadline: 1100 } });
    clock.now = 1101;
    await vi.waitFor(() => {
      expect(controller.state).toEqual({ phase: "looking" });
    });
    held = false;
    await vi.waitFor(() => {
      expect(controller.state).toMatchObject({ phase: "ready", via: "page" });
    });
    controller.stop();
    await running;
  });
});

describe("leaving while the signer is still claiming", () => {
  test("an approve that starts after leaving is rejected so the lease and lock are released", async () => {
    let enter: (() => void) | undefined;
    const gate = new Promise<void>((open) => {
      enter = open;
    });
    const outcomes: string[] = [];
    const { controller } = setup({
      held: false,
      takeOver: async (approve) => {
        // claim・復号の待ち（この間に利用者が画面を離れる）
        await gate;
        try {
          await approve(request, new AbortController().signal);
        } catch (error) {
          outcomes.push(String(error));
          throw error;
        }
        return "completed";
      },
    });
    const running = controller.start();
    await vi.waitFor(() => {
      expect(controller.state.phase).toBe("looking");
    });
    controller.stop();
    enter?.();
    await running;
    expect(outcomes).toEqual(["Error: left"]);
  });
});

describe("leaving or timing out while the signer is still claiming", () => {
  test("a deadline reached during the claim is shown as expired even when the reject propagates", async () => {
    const clock = { now: 1000 };
    let enter: (() => void) | undefined;
    const gate = new Promise<void>((open) => {
      enter = open;
    });
    const { controller } = setup({
      held: false,
      now: () => clock.now,
      takeOver: async (approve) => {
        await gate;
        await approve(request, new AbortController().signal);
        return "completed";
      },
    });
    const running = controller.start();
    clock.now = request.deadline + 1;
    enter?.();
    await running;
    expect(controller.state).toEqual({ phase: "closed", reason: "expired" });
  });

  test("an approve that starts after the deadline is rejected too", async () => {
    const clock = { now: 1000 };
    const outcomes: string[] = [];
    let enter: (() => void) | undefined;
    const gate = new Promise<void>((open) => {
      enter = open;
    });
    const { controller } = setup({
      held: false,
      now: () => clock.now,
      takeOver: async (approve) => {
        await gate;
        try {
          await approve(request, new AbortController().signal);
        } catch (error) {
          outcomes.push(String(error));
        }
        return "released";
      },
    });
    const running = controller.start();
    clock.now = request.deadline + 1;
    enter?.();
    await running;
    expect(outcomes).toEqual(["Error: expired"]);
  });
});

const big = (size: number) => ({
  ...request,
  request: {
    metadata: { name: "a".repeat(size), url: "u".repeat(size), image: null },
    requestedPermissions: "p".repeat(size),
  },
});

describe("channel limits match the signer's", () => {
  test("accepts a 4096-byte permission string and metadata, refuses 4097 bytes", async () => {
    const { channel, controller } = setup({ held: true });
    const running = controller.start();
    await vi.waitFor(() => {
      expect(channel.sent.length).toBeGreaterThan(0);
    });
    channel.emit({ type: "approval.pending", request: big(4097) });
    expect(controller.state.phase).toBe("looking");
    channel.emit({ type: "approval.pending", request: big(4096) });
    expect(controller.state.phase).toBe("ready");
    controller.stop();
    await running;
  });
});

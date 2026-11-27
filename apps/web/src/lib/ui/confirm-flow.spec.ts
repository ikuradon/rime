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
    expect(controller.state).toMatchObject({ phase: "ready", via: "worker" });
    held = false;
    await vi.waitFor(() => {
      expect(controller.state).toMatchObject({ phase: "ready", via: "page" });
    });
    expect(taken).toEqual(["page"]);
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

  test("uses the signer's deadline, so an earlier one stops the buttons", async () => {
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
    expect(controller.state).toEqual({ phase: "closed", reason: "expired" });
    await running;
  });
});

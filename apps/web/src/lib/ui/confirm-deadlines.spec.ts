import { describe, expect, test, vi } from "vite-plus/test";
import { accountId, jobId, request, setup } from "./confirm-support.ts";

// L19: 署名器の ask の期限は SW のフォームの期限にすぎない。代行の可否と「期限切れ」はジョブの締め切りで決める。
describe("the ask deadline versus the job deadline", () => {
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
});

describe("the ask deadline passes while the SW shows the form", () => {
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
    clock.now = 1101;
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
});

describe("the form expires with no message at all", () => {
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

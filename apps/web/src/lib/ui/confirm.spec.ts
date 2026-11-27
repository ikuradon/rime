import { describe, expect, test, vi } from "vite-plus/test";
import { confirmUrl, jobLockName, parseConfirmQuery } from "./confirm-contract.ts";
import type { ConfirmDeps } from "./confirm.ts";
import { accountId, jobId, request, setup } from "./confirm-support.ts";

describe("contract", () => {
  test("the notification URL round-trips and bad queries are refused", () => {
    const url = new URL(confirmUrl(accountId, jobId, 2000), "https://rime.example");
    expect(url.pathname).toBe("/confirm");
    expect(parseConfirmQuery(url.searchParams)).toEqual({ accountId, jobId, deadline: 2000 });
    expect(parseConfirmQuery(new URLSearchParams({ account: "x", job: jobId }))).toBeNull();
    expect(jobLockName(accountId, jobId)).toBe(`rime-job:${accountId}:${jobId}`);
  });
});

describe("confirm page with a service worker", () => {
  test("shows the details a service worker holds and sends the decision back", async () => {
    const { channel, controller, states } = setup({ held: true });
    const running = controller.start();
    await vi.waitFor(() => {
      expect(channel.sent[0]).toMatchObject({ type: "approval.get" });
    });
    channel.emit({ type: "approval.pending", request });
    expect(controller.state).toMatchObject({ phase: "ready", via: "worker" });
    controller.decide({ kind: "allow", permissions: { methods: ["sign_event"], kinds: [] } });
    expect(channel.sent.at(-1)).toMatchObject({
      type: "approval.decide",
      accountId,
      jobId,
      approval: { kind: "allow" },
    });
    channel.emit({ type: "approval.accepted", accountId, jobId });
    await running;
    expect(states.at(-1)).toEqual({ phase: "done", decision: "finished" });
  });

  test("ignores messages for another job", async () => {
    const { channel, controller } = setup({ held: true });
    const running = controller.start();
    await vi.waitFor(() => {
      expect(channel.sent).not.toHaveLength(0);
    });
    channel.emit({ type: "approval.pending", request: { ...request, jobId: "dd".repeat(32) } });
    expect(controller.state.phase).toBe("looking");
    controller.stop();
    await running;
  });
});

const takeOver: ConfirmDeps["takeOver"] = async (approve) => {
  await approve(request, new AbortController().signal);
  return "completed";
};

describe("confirm page without a service worker", () => {
  test("when no worker holds the job lock the page processes the job itself", async () => {
    const { controller, states } = setup({ held: false, takeOver });
    const running = controller.start();
    await vi.waitFor(() => {
      expect(controller.state).toMatchObject({ phase: "ready", via: "page" });
    });
    controller.decide({ kind: "deny" });
    await running;
    expect(states.map((state) => state.phase)).toEqual(["ready", "sending", "done"]);
  });

  test("a closed message ends the page without an answer", async () => {
    const { channel, controller } = setup({ held: true });
    const running = controller.start();
    channel.emit({ type: "approval.closed", accountId, jobId, reason: "unknown" });
    await running;
    expect(controller.state).toEqual({ phase: "closed", reason: "unknown" });
  });

  test("past the deadline nothing is looked up or decided", async () => {
    const { channel, controller } = setup({ held: false, now: 2001 });
    await controller.start();
    expect(controller.state).toEqual({ phase: "closed", reason: "expired" });
    expect(channel.sent).toEqual([]);
    controller.decide({ kind: "deny" });
    expect(channel.sent).toEqual([]);
  });

  test("a page takeover that finds the job already gone reports it", async () => {
    const { controller } = setup({ held: false, takeOver: () => Promise.resolve("ignored") });
    await controller.start();
    expect(controller.state).toEqual({ phase: "closed", reason: "unknown" });
  });
});

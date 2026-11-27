import { describe, expect, test, vi } from "vite-plus/test";
import type { Approval } from "./confirm-contract.ts";
import type { ConfirmDeps } from "./confirm.ts";
import { accountId, jobId, request, setup } from "./confirm-support.ts";

// docs/architecture.md 5 章「確認ページと Service Worker の引き継ぎ」の遷移表の、ページ側の試験。
// 名前の先頭の T は表の行番号。

const ids = { accountId, jobId };
const phase = (controller: { state: { phase: string } }) => controller.state.phase;

/** approve を受け取って判断を待ち、結果を記録する takeOver。 */
function recordingTakeOver(log: { approvals: Approval[]; rejects: string[]; calls: number }) {
  const takeOver: ConfirmDeps["takeOver"] = async (approve) => {
    log.calls += 1;
    try {
      log.approvals.push(await approve(request, new AbortController().signal));
    } catch (error) {
      log.rejects.push(String(error));
      throw error;
    }
    return "completed";
  };
  return takeOver;
}

const newLog = () => ({ approvals: [] as Approval[], rejects: [] as string[], calls: 0 });

async function asked(channel: { sent: unknown[] }): Promise<void> {
  await vi.waitFor(() => {
    expect(channel.sent.length).toBeGreaterThan(0);
  });
}

describe("T2・T3・T4・T5: the happy paths", () => {
  test("T2: a free lock lets the page process the job (ready/via:page)", async () => {
    const log = newLog();
    const { controller } = setup({ held: false, takeOver: recordingTakeOver(log) });
    const running = controller.start();
    await vi.waitFor(() => {
      expect(controller.state).toMatchObject({ phase: "ready", via: "page" });
    });
    controller.stop();
    await running;
    expect(log.calls).toBe(1);
  });

  test("T3: closed{decided} while waiting ends the page as closed/decided", async () => {
    const { channel, controller } = setup({ held: true });
    const running = controller.start();
    await asked(channel);
    channel.emit({ type: "approval.closed", ...ids, reason: "decided" });
    await running;
    expect(controller.state).toEqual({ phase: "closed", reason: "decided" });
  });

  test("T4: pending moves looking to ready/via:sw", async () => {
    const { channel, controller } = setup({ held: true });
    const running = controller.start();
    await asked(channel);
    expect(phase(controller)).toBe("looking");
    channel.emit({ type: "approval.pending", request });
    expect(controller.state).toMatchObject({ phase: "ready", via: "sw" });
    controller.stop();
    await running;
  });

  test("T5: decide sends once, stays submitting until accepted, then done", async () => {
    const { channel, controller } = setup({ held: true });
    const running = controller.start();
    await asked(channel);
    channel.emit({ type: "approval.pending", request });
    controller.decide({ kind: "deny" });
    controller.decide({ kind: "deny" });
    expect(phase(controller)).toBe("sending");
    expect(
      channel.sent.filter((m) => (m as { type: string }).type === "approval.decide"),
    ).toHaveLength(1);
    channel.emit({ type: "approval.accepted", ...ids });
    await running;
    expect(controller.state).toEqual({ phase: "done", decision: "finished" });
  });
});

describe("T6・T7・T8: the service worker leaves", () => {
  test("T6: released (before the lock is freed) discards the form and keeps trying, then T2", async () => {
    let held = true;
    const log = newLog();
    const { channel, controller } = setup({ held: () => held, takeOver: recordingTakeOver(log) });
    const running = controller.start();
    await asked(channel);
    channel.emit({ type: "approval.pending", request });
    channel.emit({ type: "approval.released", ...ids });
    expect(phase(controller)).toBe("looking");
    expect(log.calls).toBe(0);
    held = false;
    await vi.waitFor(() => {
      expect(controller.state).toMatchObject({ phase: "ready", via: "page" });
    });
    controller.stop();
    await running;
  });

  test("T6: a lease-end closed/expired before the deadline is not the end of the job (gate A)", async () => {
    let held = true;
    const log = newLog();
    const { channel, controller } = setup({ held: () => held, takeOver: recordingTakeOver(log) });
    const running = controller.start();
    await asked(channel);
    channel.emit({ type: "approval.pending", request });
    channel.emit({ type: "approval.closed", ...ids, reason: "expired" });
    expect(phase(controller)).toBe("looking");
    held = false;
    await vi.waitFor(() => {
      expect(log.calls).toBe(1);
    });
    expect(controller.state).toMatchObject({ phase: "ready", via: "page" });
    controller.stop();
    await running;
  });
});

describe("T7・T8: the job ends or the SW stops", () => {
  test("T7: closed{expired} at the deadline and closed{unknown} end the job", async () => {
    const clock = { now: 1000 };
    const { channel, controller } = setup({ held: true, now: () => clock.now });
    const running = controller.start();
    await asked(channel);
    clock.now = request.deadline;
    channel.emit({ type: "approval.closed", ...ids, reason: "expired" });
    await running;
    expect(controller.state).toEqual({ phase: "closed", reason: "expired" });
    const other = setup({ held: true });
    const second = other.controller.start();
    await asked(other.channel);
    other.channel.emit({ type: "approval.closed", ...ids, reason: "unknown" });
    await second;
    expect(other.controller.state).toEqual({ phase: "closed", reason: "unknown" });
  });

  test("T8: the SW disappears silently, the page keeps trying and takes over", async () => {
    let held = true;
    const log = newLog();
    const { channel, controller } = setup({ held: () => held, takeOver: recordingTakeOver(log) });
    const running = controller.start();
    await asked(channel);
    channel.emit({ type: "approval.pending", request });
    expect(controller.state).toMatchObject({ phase: "ready", via: "sw" });
    held = false;
    await vi.waitFor(() => {
      expect(controller.state).toMatchObject({ phase: "ready", via: "page" });
    });
    expect(log.calls).toBe(1);
    controller.stop();
    await running;
  });
});

describe("T9・T10: the decision", () => {
  test("T9: a decision sent to a SW that is gone does not stall in submitting, and is not carried over", async () => {
    let held = true;
    const log = newLog();
    const { channel, controller } = setup({ held: () => held, takeOver: recordingTakeOver(log) });
    const running = controller.start();
    await asked(channel);
    channel.emit({ type: "approval.pending", request });
    controller.decide({ kind: "allow", permissions: { methods: ["get_public_key"], kinds: [] } });
    expect(phase(controller)).toBe("sending");
    held = false;
    await vi.waitFor(() => {
      expect(controller.state).toMatchObject({ phase: "ready", via: "page" });
    });
    expect(log.approvals).toEqual([]);
    controller.stop();
    await running;
  });

  test("T10: the page's decision goes to the signer, and the signer's result decides the screen", async () => {
    const log = newLog();
    const { controller, states } = setup({ held: false, takeOver: recordingTakeOver(log) });
    const running = controller.start();
    await vi.waitFor(() => {
      expect(phase(controller)).toBe("ready");
    });
    controller.decide({ kind: "deny" });
    await running;
    expect(log.approvals).toEqual([{ kind: "deny" }]);
    expect(states.at(-1)).toEqual({ phase: "done", decision: "finished" });
  });

  test("T10: a signer that released the job at the job deadline shows closed/expired, a failure closed/failed", async () => {
    const clock = { now: 1000 };
    const released = setup({
      held: false,
      now: () => clock.now,
      takeOver: () => {
        clock.now = 2000;
        return Promise.resolve("released");
      },
    });
    await released.controller.start();
    expect(released.controller.state).toEqual({ phase: "closed", reason: "expired" });
    const failing = setup({ held: false, takeOver: () => Promise.reject(new Error("boom")) });
    await failing.controller.start();
    expect(failing.controller.state).toEqual({ phase: "closed", reason: "failed" });
  });
});

describe("T11・T12・T15・T16: deadline and leaving", () => {
  test("T11: the page's wait is rejected at the earlier deadline and the lock is freed (gate B)", async () => {
    const clock = { now: 1000 };
    const log = newLog();
    const takeOver = recordingTakeOver(log);
    const { controller } = setup({ held: false, now: () => clock.now, takeOver });
    const running = controller.start();
    await vi.waitFor(() => {
      expect(phase(controller)).toBe("ready");
    });
    // URL の期限（2000）より署名器の期限（2100）が遅くても、ページの期限で終わる。
    clock.now = request.deadline;
    await running;
    expect(log.rejects).toEqual(["Error: expired"]);
    expect(controller.state).toEqual({ phase: "closed", reason: "expired" });
  });
});

describe("T12・T15・T16: leaving and the deadline while looking or waiting", () => {
  test("T12: leaving rejects the wait and frees the lock", async () => {
    const log = newLog();
    const { controller } = setup({ held: false, takeOver: recordingTakeOver(log) });
    const running = controller.start();
    await vi.waitFor(() => {
      expect(phase(controller)).toBe("ready");
    });
    controller.stop();
    await running;
    expect(log.rejects).toEqual(["Error: left"]);
  });

  test("T15: looking at the deadline stops trying and shows closed/expired", async () => {
    const clock = { now: 1000 };
    const { channel, controller } = setup({ held: true, now: () => clock.now });
    const running = controller.start();
    await asked(channel);
    clock.now = request.deadline;
    await running;
    expect(controller.state).toEqual({ phase: "closed", reason: "expired" });
  });

  test("T16: ready/via:sw at the deadline closes without waiting for the SW and disables decide", async () => {
    const clock = { now: 1000 };
    const { channel, controller } = setup({ held: true, now: () => clock.now });
    const running = controller.start();
    await asked(channel);
    channel.emit({ type: "approval.pending", request });
    clock.now = request.deadline;
    await running;
    expect(controller.state).toEqual({ phase: "closed", reason: "expired" });
    const before = channel.sent.length;
    controller.decide({ kind: "deny" });
    expect(channel.sent).toHaveLength(before);
  });
});

describe("T13・T14: late notices", () => {
  test("T13: while the page holds the lock, released and closed from the SW change nothing", async () => {
    const log = newLog();
    const { channel, controller } = setup({ held: false, takeOver: recordingTakeOver(log) });
    const running = controller.start();
    await vi.waitFor(() => {
      expect(phase(controller)).toBe("ready");
    });
    channel.emit({ type: "approval.released", ...ids });
    channel.emit({ type: "approval.closed", ...ids, reason: "decided" });
    channel.emit({ type: "approval.accepted", ...ids });
    channel.emit({ type: "approval.pending", request });
    expect(controller.state).toMatchObject({ phase: "ready", via: "page" });
    controller.stop();
    await running;
  });

  test("T14: after the job ended, late notices change nothing", async () => {
    const { channel, controller } = setup({ held: true });
    const running = controller.start();
    await asked(channel);
    channel.emit({ type: "approval.closed", ...ids, reason: "decided" });
    await running;
    channel.emit({ type: "approval.pending", request });
    channel.emit({ type: "approval.released", ...ids });
    channel.emit({ type: "approval.accepted", ...ids });
    expect(controller.state).toEqual({ phase: "closed", reason: "decided" });
  });
});

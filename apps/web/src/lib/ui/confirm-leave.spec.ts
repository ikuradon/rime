import { describe, expect, test, vi } from "vite-plus/test";
import { request, setup } from "./confirm-support.ts";
import { gatedTransport } from "./signer.ts";

const phase = (controller: { state: { phase: string } }) => controller.state.phase;

describe("the page's wait is always rejected (click before the watcher, leaving)", () => {
  test("gate repro: the deadline is reached and the click comes before the watcher's tick", async () => {
    const clock = { now: 1000 };
    const rejects: string[] = [];
    const signals: AbortSignal[] = [];
    const { controller } = setup({
      held: false,
      now: () => clock.now,
      pollMs: 60_000,
      takeOver: async (approve, cancel) => {
        signals.push(cancel);
        try {
          // 署名器の ask の期限（2100）は URL の期限（2000）より遅い。
          await approve({ ...request, deadline: 2100 }, new AbortController().signal);
        } catch (error) {
          rejects.push(String(error));
          throw error;
        }
        return "completed";
      },
    });
    const running = controller.start();
    await vi.waitFor(() => {
      expect(phase(controller)).toBe("ready");
    });
    clock.now = 2000;
    controller.decide({ kind: "deny" });
    await running;
    expect(rejects).toEqual(["Error: expired"]);
    expect(controller.state).toEqual({ phase: "closed", reason: "expired" });
    expect(signals[0]?.aborted).toBe(true);
  });
});

describe("leaving", () => {
  test("leaving aborts the in-flight communication signal and rejects the wait", async () => {
    const rejects: string[] = [];
    let cancelled: AbortSignal | undefined;
    const { controller } = setup({
      held: false,
      takeOver: async (approve, cancel) => {
        cancelled = cancel;
        try {
          await approve(request, new AbortController().signal);
        } catch (error) {
          rejects.push(String(error));
          throw error;
        }
        return "completed";
      },
    });
    const running = controller.start();
    await vi.waitFor(() => {
      expect(phase(controller)).toBe("ready");
    });
    expect(cancelled?.aborted).toBe(false);
    controller.stop();
    await running;
    expect(rejects).toEqual(["Error: left"]);
    expect(cancelled?.aborted).toBe(true);
  });
});

const ok: typeof fetch = () => Promise.resolve(new Response("{}"));

const hanging: typeof fetch = (_input, init) =>
  new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    // 本物の fetch と同じく、すでに abort 済みなら即座に reject する。
    if (signal?.aborted === true) reject(new Error("aborted"));
    signal?.addEventListener("abort", () => {
      reject(new Error("aborted"));
    });
  });

describe("gated transport", () => {
  test("after cancel, claim/renew/steps are cut and no new job request starts", async () => {
    const cancel = new AbortController();
    const gated = gatedTransport(hanging, cancel.signal, 20);
    const inFlight = gated("https://x/v1/jobs/aa/steps");
    cancel.abort();
    await expect(inFlight).rejects.toThrow("aborted");
    await expect(gated("https://x/v1/jobs/aa/claim")).rejects.toThrow("aborted");
  });

  test("release still goes out after cancel, bounded by its own timeout", async () => {
    const cancel = new AbortController();
    cancel.abort();
    const gated = gatedTransport(hanging, cancel.signal, 20);
    const started = Date.now();
    await expect(gated("https://x/v1/jobs/aa/release")).rejects.toThrow("aborted");
    expect(Date.now() - started).toBeLessThan(2000);
    const delivered = await gatedTransport(ok, cancel.signal, 20)("https://x/v1/jobs/aa/release");
    expect(delivered.ok).toBe(true);
  });
});

describe("the page's own ask deadline (earlier than the job's)", () => {
  test("shows the form's deadline, drops the form at the ask end, and re-claims while the job is open", async () => {
    const clock = { now: 1000 };
    let calls = 0;
    const { controller, states } = setup({
      held: false,
      now: () => clock.now,
      takeOver: (approve) => {
        calls += 1;
        const ask = new AbortController();
        const wait = approve({ ...request, deadline: 1120 }, ask.signal);
        return endOrWait(calls, clock, ask, wait);
      },
    });
    const running = controller.start();
    await vi.waitFor(() => {
      expect(calls).toBe(2);
    });
    await vi.waitFor(() => {
      expect(controller.state).toMatchObject({ phase: "ready", via: "page" });
    });
    expect(controller.effectiveDeadline).toBe(1120);
    expect(states.some((state) => state.phase === "closed")).toBe(false);
    controller.stop();
    await running;
  });
});

/** 1 回目は ask が 1120 で終わる（署名器は NoReply → release して released を返す）。2 回目は判断を待つ。 */
async function endOrWait(
  calls: number,
  clock: { now: number },
  ask: AbortController,
  wait: Promise<unknown>,
): Promise<"released" | "completed"> {
  const first = [1].includes(calls);
  clock.now = first ? 1121 : clock.now;
  if (first) ask.abort();
  if (!first) await wait;
  return first ? "released" : "completed";
}

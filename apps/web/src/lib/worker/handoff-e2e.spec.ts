/* oxlint-disable eslint/max-lines-per-function -- 同じ端末の二つの入口（SW とページ）をつなぐ CI の試験 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { jobLockName } from "../ui/confirm-contract.ts";
import { accountId, job, jobId } from "./handler-support.ts";
import { rig } from "./handoff-e2e-support.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const lock = jobLockName(accountId, jobId);
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("one device, two entrances: the record and complete reach the server once per job", () => {
  it("T7 automatic: the SW completes; the page opened later does not send another record, notice before the unlock", async () => {
    const r = rig("auto", "auto");
    await r.handler.handle(job);
    expect(r.server).toMatchObject({ decisions: 1, completes: 1 });
    // ページはあとから開く。ロックは空いていて取れるが、ジョブはすでに終わっている（claim は ignored）。
    const running = r.controller.start();
    await advance(10);
    await running;
    expect(r.server).toMatchObject({ decisions: 1, completes: 1 });
    expect(r.locks.free).toBe(true);
  });

  it("T7 notice delivered after the page took the lock: ignored, still one record", async () => {
    const r = rig("auto", "auto");
    r.channel.delayed = true;
    const running = r.controller.start();
    await advance(10);
    await r.handler.handle(job);
    r.channel.flush();
    await advance(2000);
    await running;
    expect(r.server).toMatchObject({ decisions: 1, completes: 1 });
    expect(r.locks.free).toBe(true);
  });

  it("T6 before the unlock: the SW's wait ends at the ask deadline, the page takes over and sends the one record", async () => {
    const r = rig({ askDeadline: 1500 }, { askDeadline: 1900 });
    const sw = r.handler.handle(job);
    await advance(10);
    const page = r.controller.start();
    await advance(10);
    expect(r.locks.log).toEqual(["lock"]);
    r.clock.now = 1500;
    await advance(500_000);
    await sw;
    expect(r.channel.sentBySw.map((m) => m.type)).toContain("approval.released");
    // ページが代行して判断を待つ。
    await advance(2000);
    expect(r.controller.state).toMatchObject({ phase: "ready", via: "page" });
    r.controller.decide({ kind: "deny" });
    await advance(10);
    await page;
    expect(r.server).toMatchObject({ decisions: 1, completes: 1 });
    expect(r.locks.free).toBe(true);
  });

  it("T6 notice delivered after the page owns the lock: ignored, one record", async () => {
    const r = rig({ askDeadline: 1500 }, { askDeadline: 1900 });
    r.channel.delayed = true;
    const sw = r.handler.handle(job);
    await advance(10);
    const page = r.controller.start();
    await advance(10);
    r.clock.now = 1500;
    await advance(500_000);
    await sw;
    await advance(2000);
    expect(r.controller.state).toMatchObject({ phase: "ready", via: "page" });
    r.channel.flush();
    expect(r.controller.state).toMatchObject({ phase: "ready", via: "page" });
    r.controller.decide({ kind: "deny" });
    await advance(10);
    await page;
    expect(r.server).toMatchObject({ decisions: 1, completes: 1 });
    expect(r.locks.free).toBe(true);
  });

  it("T9: a decision the SW did not accept is not carried over; the page asks again and sends one record", async () => {
    const end = new AbortController();
    const r = rig({ askDeadline: 1900 }, { askDeadline: 1900 }, { leaseEnd: end.signal });
    const sw = r.handler.handle(job);
    await advance(10);
    const page = r.controller.start();
    await advance(10);
    expect(r.controller.state).toMatchObject({ phase: "ready", via: "sw" });
    r.channel.delayed = true;
    // SW の待ちが先に終わる（リースの終わり）。released はまだページに届かない。
    end.abort();
    await advance(10);
    await sw;
    expect(r.channel.sentBySw.map((m) => m.type)).toContain("approval.released");
    r.controller.decide({ kind: "deny" });
    expect(r.channel.sentBySw.some((m) => m.type === "approval.accepted")).toBe(false);
    expect(r.server.decisions).toBe(0);
    // 遅れて released が届き、ページは送った判断を持ち越さずに、ロックを取って代行する。
    r.channel.flush();
    await advance(3000);
    expect(r.server.decisions).toBe(0);
    expect(r.controller.state).toMatchObject({ phase: "ready", via: "page" });
    r.controller.decide({ kind: "deny" });
    await advance(10);
    await page;
    expect(r.server).toMatchObject({ decisions: 1, completes: 1 });
    expect(r.locks.free).toBe(true);
  });

  it("the SW vanishes right after the record: the re-push and the page do not send another", async () => {
    const r = rig({ askDeadline: 1900 }, "auto");
    void r.handler.handle(job);
    await advance(10);
    const page = r.controller.start();
    await advance(10);
    expect(r.controller.state).toMatchObject({ phase: "ready", via: "sw" });
    r.controller.decide({ kind: "deny" });
    r.channel.dropped = true;
    r.locks.forceRelease(lock);
    await advance(10);
    await page;
    expect(r.server).toMatchObject({ decisions: 1, completes: 1 });
    r.restartSw();
    await r.handler.handle(job);
    expect(r.server).toMatchObject({ decisions: 1, completes: 1 });
    expect(r.locks.free).toBe(true);
  });

  it("the SW vanishes after accepting but before the record: the re-push asks again and the record is sent once", async () => {
    const r = rig({ askDeadline: 1900 }, "auto", { hangAfterDecision: true });
    void r.handler.handle(job);
    await advance(10);
    const page = r.controller.start();
    await advance(10);
    r.controller.decide({ kind: "deny" });
    expect(r.channel.sentBySw.some((m) => m.type === "approval.accepted")).toBe(true);
    await advance(10);
    await page;
    expect(r.server.decisions).toBe(0);
    r.locks.forceRelease(lock);
    // 再配送の push: 新しい処理が同じジョブを確認し直し、受け取った判断で一回だけ記録する。
    r.restartSw();
    const second = r.handler.handle(job);
    await advance(10);
    r.handler.receiveApproval({
      type: "approval.decide",
      accountId,
      jobId,
      approval: { kind: "deny" },
    });
    await second;
    expect(r.server).toMatchObject({ decisions: 1, completes: 1 });
    expect(r.locks.free).toBe(true);
  });
});

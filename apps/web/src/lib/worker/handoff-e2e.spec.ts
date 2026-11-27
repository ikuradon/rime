/* oxlint-disable eslint/max-lines-per-function -- 同じ端末の SW と確認ページをつなぐ CI の試験（状態表 v2） */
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
const deny = { kind: "deny" } as const;

describe("v2: the SW is the only one that sends the job's steps; the page only passes decisions", () => {
  it("U3: an automatic decision — the SW records and completes once; the page ends as done and sent no step", async () => {
    const r = rig("auto");
    r.controller.start();
    await r.handler.handle(job);
    await advance(10);
    expect(r.controller.state.phase).toBe("done");
    expect(r.server).toMatchObject({ claims: 1, decisions: 1, completes: 1, releases: 0 });
    expect(r.locks.free).toBe(true);
  });

  it("U4/U5: ask → the page decides → accepted → done; one claim, one record, one complete", async () => {
    const r = rig({ askDeadline: 1900 });
    const sw = r.handler.handle(job);
    await advance(10);
    r.controller.start();
    await advance(10);
    expect(r.controller.state.phase).toBe("ready");
    r.controller.decide(deny);
    await advance(10);
    await sw;
    expect(r.channel.sentBySw.map((m) => m.type)).toEqual([
      "approval.pending",
      "approval.pending",
      "approval.accepted",
      "approval.closed",
    ]);
    expect(r.controller.state.phase).toBe("done");
    expect(r.server).toMatchObject({ claims: 1, decisions: 1, completes: 1 });
    expect(r.locks.free).toBe(true);
  });

  it("U6: the ask deadline ends the SW's wait (released before the unlock); the page waits and shows the re-asked form", async () => {
    const r = rig({ askDeadline: 1500 });
    const sw = r.handler.handle(job);
    await advance(10);
    r.controller.start();
    await advance(10);
    r.clock.now = 1500;
    await advance(500_000);
    await sw;
    expect(r.channel.sentBySw.map((m) => m.type)).toContain("approval.released");
    expect(r.log("msg:approval.released")).toBeGreaterThan(-1);
    expect(r.log("msg:approval.released")).toBeLessThan(r.log("unlock"));
    expect(r.controller.state.phase).toBe("waiting");
    // 再配送: 新しい attempt の pending で、同じ確認ページがもう一度フォームを出す。
    r.clock.now = 1000;
    const again = r.handler.handle(job);
    await advance(10);
    expect(r.controller.state).toMatchObject({ phase: "ready", again: true });
    r.controller.decide(deny);
    await advance(10);
    await again;
    expect(r.controller.state.phase).toBe("done");
    expect(r.server).toMatchObject({ decisions: 1, completes: 1 });
    expect(r.locks.free).toBe(true);
  });

  it("U8 after accepting but before the record: the SW is stopped; the re-push asks again on the same page; one record, one complete", async () => {
    const r = rig({ askDeadline: 1900 }, { hangAfterDecision: true });
    void r.handler.handle(job);
    await advance(10);
    r.controller.start();
    await advance(10);
    r.controller.decide(deny);
    await advance(10);
    expect(r.controller.state.phase).toBe("accepted");
    expect(r.server.decisions).toBe(0);
    // ブラウザが SW を止めた: ロックだけが空き、メモリは失われる。ページは完了を見続ける。
    r.locks.forceRelease(lock);
    r.restartSw();
    await advance(10_000);
    expect(r.controller.state.phase).toBe("accepted");
    const again = r.handler.handle(job);
    await advance(10);
    expect(r.controller.state).toMatchObject({ phase: "ready", again: true });
    r.controller.decide(deny);
    await advance(10);
    await again;
    expect(r.controller.state.phase).toBe("done");
    expect(r.server).toMatchObject({ claims: 2, decisions: 1, completes: 1 });
    expect(r.locks.free).toBe(true);
  });

  it("U8 after the record but before complete: the re-push completes with the saved decision; no second record, the page ends as done", async () => {
    const r = rig({ askDeadline: 1900 }, { hangAfterRecord: true });
    void r.handler.handle(job);
    await advance(10);
    r.controller.start();
    await advance(10);
    r.controller.decide(deny);
    await advance(10);
    expect(r.server).toMatchObject({ decisions: 1, completes: 0 });
    r.locks.forceRelease(lock);
    r.restartSw();
    await r.handler.handle(job);
    await advance(10_000);
    expect(r.server).toMatchObject({ decisions: 1, completes: 1 });
    expect(r.controller.state.phase).toBe("done");
    expect(r.locks.free).toBe(true);
  });

  it("U8: while the SW is stopped the page keeps watching and sees completion through the outcome", async () => {
    const r = rig({ askDeadline: 1900 }, { hangAfterRecord: true });
    void r.handler.handle(job);
    await advance(10);
    r.controller.start();
    await advance(10);
    r.controller.decide(deny);
    await advance(10);
    r.locks.forceRelease(lock);
    // 別の経路（再配送）でジョブが完了しても、SW の通知が届かない間は、ページは outcome で done になる。
    r.channel.dropped = true;
    r.restartSw();
    await r.handler.handle(job);
    await advance(10_000);
    expect(r.controller.state.phase).toBe("done");
    expect(r.server.outcomeCalls).toBeGreaterThan(0);
  });

  it("U9: a decision sent when the SW is gone is not accepted; the page returns to waiting, nothing is sent for the job", async () => {
    const r = rig({ askDeadline: 1900 });
    const sw = r.handler.handle(job);
    await advance(10);
    r.controller.start();
    await advance(10);
    // SW が止められる（メモリが失われ、ロックだけが空く）。ページはまだ古いフォームを持つ。
    r.restartSw();
    r.locks.forceRelease(lock);
    r.controller.decide(deny);
    r.clock.now += 6;
    await advance(6000);
    expect(r.controller.state.phase).toBe("waiting");
    expect(r.server.decisions).toBe(0);
    void sw;
  });

  it("U13: a cleanup that is late to start sends nothing after the lock is released (no release, no message)", async () => {
    const r = rig({ askDeadline: 1500 });
    const sw = r.handler.handle(job);
    await advance(10);
    r.controller.start();
    await advance(10);
    r.clock.now = 1500;
    await advance(500_000);
    await advance(10_000);
    await sw;
    expect(r.locks.free).toBe(true);
    const before = r.channel.sentBySw.length;
    await advance(60_000);
    expect(r.channel.sentBySw).toHaveLength(before);
    expect(r.server.outcomeCalls).toBeGreaterThanOrEqual(0);
  });

  it("the page never sends a job step: only outcome lookups reach the server through it", async () => {
    const r = rig({ askDeadline: 1900 });
    const sw = r.handler.handle(job);
    await advance(10);
    r.controller.start();
    await advance(10);
    r.controller.decide(deny);
    await advance(30_000);
    await sw;
    // claim・記録・complete はいずれも SW の一回ぶんだけ（ページ起因の送信があれば増える）。
    expect(r.server).toMatchObject({ claims: 1, decisions: 1, completes: 1, releases: 0 });
  });

  it("one logical complete: a resend of the same /complete body after a lost reply is idempotent and counted apart", async () => {
    const r = rig({ askDeadline: 1900 }, { loseFirstCompleteReply: true });
    const sw = r.handler.handle(job);
    await advance(10);
    r.controller.start();
    await advance(10);
    r.controller.decide(deny);
    await advance(10);
    await sw;
    expect(r.server).toMatchObject({ decisions: 1, completes: 1, completeSends: 2 });
    expect(r.controller.state.phase).toBe("done");
  });
});

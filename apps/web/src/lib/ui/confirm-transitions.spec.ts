import { describe, expect, test, vi } from "vite-plus/test";
import { ids, pending, request, setup } from "./confirm-support.ts";

// docs/architecture.md 5 章「確認ページと Service Worker の引き継ぎ」の状態表 v2 の、ページ側の試験。
// 名前の先頭の U は表の行番号。U1・U13 は SW だけの行（P8 の試験）。

const phase = (controller: { state: { phase: string } }) => controller.state.phase;
const allow = { kind: "allow", permissions: { methods: ["get_public_key"], kinds: [] } } as const;

describe("U2・U3・U4・U5: opening, auto decision, ask, decide", () => {
  test("U2: opening sends get, shows waiting, and keeps asking until a pending arrives", async () => {
    const { channel, controller } = setup();
    controller.start();
    expect(channel.count("approval.get")).toBe(1);
    expect(phase(controller)).toBe("waiting");
    await vi.waitFor(() => {
      expect(channel.count("approval.get")).toBeGreaterThan(2);
    });
    channel.emit(pending("a1"));
    expect(controller.state).toMatchObject({ phase: "ready", attempt: "a1", again: false });
    controller.stop();
  });

  test("U3: closed{decided} (auto decision) shows done", () => {
    const { channel, controller } = setup();
    controller.start();
    channel.emit({ type: "approval.closed", ...ids, reason: "decided" });
    expect(controller.state).toEqual({ phase: "done" });
    controller.stop();
  });

  test("U4: pending{attempt} shows the form", () => {
    const { channel, controller } = setup();
    controller.start();
    channel.emit(pending("a1"));
    expect(controller.state).toMatchObject({ phase: "ready", attempt: "a1" });
    controller.stop();
  });
});

describe("U5: the decision", () => {
  test("U5: decide carries the attempt, submitted -> accepted, and success waits for done", () => {
    const { channel, controller } = setup();
    controller.start();
    channel.emit(pending("a1"));
    controller.decide(allow);
    controller.decide(allow);
    expect(phase(controller)).toBe("submitted");
    expect(channel.count("approval.decide")).toBe(1);
    expect(channel.sent.at(-1)).toMatchObject({ type: "approval.decide", attempt: "a1" });
    channel.emit({ type: "approval.accepted", ...ids, attempt: "other" });
    expect(phase(controller)).toBe("submitted");
    channel.emit({ type: "approval.accepted", ...ids, attempt: "a1" });
    expect(phase(controller)).toBe("accepted");
    channel.emit({ type: "approval.closed", ...ids, reason: "decided" });
    expect(controller.state).toEqual({ phase: "done" });
    controller.stop();
  });

  test("U5: accepted outside submitted changes nothing", () => {
    const { channel, controller } = setup();
    controller.start();
    channel.emit(pending("a1"));
    channel.emit({ type: "approval.accepted", ...ids, attempt: "a1" });
    expect(phase(controller)).toBe("ready");
    controller.stop();
  });
});

describe("U6・U7: the SW's wait ends or the job ends", () => {
  test("U6: released{attempt} drops the form and waits; the next pending is a new form (again)", () => {
    const { channel, controller } = setup();
    controller.start();
    channel.emit(pending("a1"));
    channel.emit({ type: "approval.released", ...ids, attempt: "zzz" });
    expect(phase(controller)).toBe("ready");
    const gets = channel.count("approval.get");
    channel.emit({ type: "approval.released", ...ids, attempt: "a1" });
    expect(phase(controller)).toBe("waiting");
    expect(channel.count("approval.get")).toBe(gets + 1);
    channel.emit(pending("a2"));
    expect(controller.state).toMatchObject({ phase: "ready", attempt: "a2", again: true });
    controller.stop();
  });

  test("U7: closed{expired} ends the page, whatever the state", () => {
    const { channel, controller } = setup();
    controller.start();
    channel.emit(pending("a1"));
    controller.decide(allow);
    channel.emit({ type: "approval.closed", ...ids, reason: "expired" });
    expect(controller.state).toEqual({ phase: "closed", reason: "expired" });
    controller.stop();
  });
});

describe("U8・U9: the SW is stopped", () => {
  test("U8: with nothing arriving, a completed outcome ends the page (accepted state)", async () => {
    const outcome = vi.fn<() => Promise<"open" | "closed" | "completed">>();
    outcome.mockResolvedValueOnce("open").mockResolvedValue("completed");
    const clock = { now: 1000 };
    const { channel, controller } = setup({ now: () => clock.now, outcome, outcomeEverySec: 1 });
    controller.start();
    channel.emit(pending("a1"));
    controller.decide(allow);
    channel.emit({ type: "approval.accepted", ...ids, attempt: "a1" });
    clock.now = 1002;
    await vi.waitFor(() => {
      expect(outcome).toHaveBeenCalledTimes(1);
    });
    clock.now = 1004;
    await vi.waitFor(() => {
      expect(controller.state).toEqual({ phase: "done" });
    });
  });
});

describe("U8: re-delivery", () => {
  test("U8: a re-delivered pending lets the user decide again on the same screen, once", () => {
    const { channel, controller } = setup();
    controller.start();
    channel.emit(pending("a1"));
    controller.decide(allow);
    channel.emit({ type: "approval.accepted", ...ids, attempt: "a1" });
    // 受理の後・記録の前に SW が止まり、再配送で新しい試行の pending が来る。
    channel.emit(pending("a2"));
    expect(controller.state).toMatchObject({ phase: "ready", attempt: "a2", again: true });
    controller.decide({ kind: "deny" });
    const decides = channel.sent.filter((message) => message.type === "approval.decide");
    expect(decides.map((message) => (message as { attempt: string }).attempt)).toEqual([
      "a1",
      "a2",
    ]);
    controller.stop();
  });

  test("U8: a duplicate pending of the same attempt is ignored", () => {
    const { channel, controller } = setup();
    controller.start();
    channel.emit(pending("a1"));
    controller.decide(allow);
    channel.emit(pending("a1"));
    expect(phase(controller)).toBe("submitted");
    controller.stop();
  });

  test("U9: no accepted in time -> back to waiting (the decision is not taken as success)", async () => {
    const clock = { now: 1000 };
    const { channel, controller } = setup({ now: () => clock.now });
    controller.start();
    channel.emit(pending("a1"));
    controller.decide(allow);
    clock.now = 1006;
    await vi.waitFor(() => {
      expect(phase(controller)).toBe("waiting");
    });
    controller.stop();
  });
});

describe("U10・U11・U12: deadline, late notices, leaving", () => {
  test("U10: the job deadline on the corrected clock ends the page and stops polling", async () => {
    const clock = { now: 1000 };
    const outcome = vi.fn<() => Promise<"open">>(() => Promise.resolve("open"));
    const { channel, controller } = setup({ now: () => clock.now, outcome });
    controller.start();
    clock.now = 2000;
    await vi.waitFor(() => {
      expect(controller.state).toEqual({ phase: "closed", reason: "expired" });
    });
    const calls = outcome.mock.calls.length;
    channel.emit(pending("a1"));
    expect(phase(controller)).toBe("closed");
    await new Promise<void>((done) => {
      setTimeout(done, 30);
    });
    expect(outcome.mock.calls.length).toBe(calls);
  });

  test("U10: opening after the deadline is closed at once; decide after it is refused", () => {
    const late = setup({ now: () => 2001 });
    late.controller.start();
    expect(late.controller.state).toEqual({ phase: "closed", reason: "expired" });
    expect(late.channel.sent).toEqual([]);
    const clock = { now: 1000 };
    const { channel, controller } = setup({ now: () => clock.now });
    controller.start();
    channel.emit(pending("a1"));
    clock.now = 2000;
    controller.decide(allow);
    expect(controller.state).toEqual({ phase: "closed", reason: "expired" });
    expect(channel.count("approval.decide")).toBe(0);
    controller.stop();
  });
});

test("the deadline closes inputs and an earlier pending outcome cannot hide completion", async () => {
  const clock = { now: 1999 };
  const first = Promise.withResolvers<"open">();
  const outcome = vi.fn<() => Promise<"open" | "completed">>(() => Promise.resolve("completed"));
  outcome.mockReturnValueOnce(first.promise);
  const { channel, controller } = setup({ now: () => clock.now, outcome });
  try {
    controller.start();
    await vi.waitFor(() => {
      expect(outcome).toHaveBeenCalledTimes(1);
    });
    clock.now = 2000;
    await vi.waitFor(() => {
      expect(phase(controller)).toBe("closed");
    });
    channel.emit(pending("late"));
    controller.decide(allow);
    expect(channel.count("approval.decide")).toBe(0);
    first.resolve("open");
    await vi.waitFor(() => {
      expect(phase(controller)).toBe("done");
    });
    expect(outcome).toHaveBeenCalledTimes(2);
  } finally {
    controller.stop();
  }
});

describe("U11・U12: late notices and leaving", () => {
  test("U11: after the end, late pending / released / accepted change nothing", () => {
    const { channel, controller } = setup();
    controller.start();
    channel.emit({ type: "approval.closed", ...ids, reason: "decided" });
    channel.emit(pending("a1"));
    channel.emit({ type: "approval.released", ...ids, attempt: "a1" });
    channel.emit({ type: "approval.accepted", ...ids, attempt: "a1" });
    expect(controller.state).toEqual({ phase: "done" });
    controller.stop();
  });

  test("U12: leaving only stops listening and polling; the page holds nothing on the server", () => {
    const { channel, controller } = setup();
    controller.start();
    channel.emit(pending("a1"));
    controller.stop();
    expect(channel.closed).toBe(true);
    // ページが送るのは get と decide だけ。ジョブの手順は一つも送らない。
    expect(channel.sent.every((m) => ["approval.get", "approval.decide"].includes(m.type))).toBe(
      true,
    );
    expect(request.deadline).toBe(2000);
  });
});

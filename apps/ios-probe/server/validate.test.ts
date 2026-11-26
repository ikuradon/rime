import { describe, expect, test } from "vite-plus/test";
import { parseReport, parseSubscribe } from "./validate.ts";

describe("parseSubscribe", () => {
  const good = {
    endpoint: "https://fcm.googleapis.com/fcm/send/abc",
    keys: { p256dh: "k", auth: "a" },
  };

  test("accepts a PushSubscription JSON", () => {
    expect(parseSubscribe({ subscription: good, userAgent: "ua" })?.subscription.endpoint).toBe(
      good.endpoint,
    );
  });

  test.each([
    null,
    {},
    { subscription: { ...good, endpoint: "https://evil.example/abc" } },
    { subscription: { endpoint: good.endpoint } },
  ])("rejects %j", (body) => {
    expect(parseSubscribe(body)).toBeNull();
  });
});

describe("parseReport", () => {
  test("accepts a received beacon", () => {
    expect(parseReport({ event: "received", pushId: "x", sentAt: 5 })).toEqual({
      event: "received",
      pushId: "x",
      sentAt: 5,
    });
  });

  test("accepts a stage beacon but not an unknown stage", () => {
    expect(parseReport({ event: "stage", pushId: "x", stage: "decrypt" })?.event).toBe("stage");
    expect(parseReport({ event: "stage", pushId: "x", stage: "rm -rf" })).toBeNull();
  });

  test("checks every field of a result, stage by stage", () => {
    const stage = { name: "decrypt", status: "ok", ms: 1, error: null, detail: null };
    const result = {
      pushId: "x",
      source: "sw",
      sentAt: 1,
      startedAt: 2,
      totalMs: 3,
      visibility: "v",
      stages: [stage],
      failedStage: null,
    };
    expect(parseReport({ event: "result", result })?.event).toBe("result");
    const badStage = { ...result, stages: [{ ...stage, status: "weird" }] };
    expect(parseReport({ event: "result", result: badStage })).toBeNull();
    const huge = { ...result, stages: Array.from({ length: 50 }, () => stage) };
    expect(parseReport({ event: "result", result: huge })).toBeNull();
  });

  test("rejects an unknown event and a result without stages", () => {
    expect(parseReport({ event: "nope" })).toBeNull();
    expect(parseReport({ event: "result", result: { pushId: "x" } })).toBeNull();
  });
});

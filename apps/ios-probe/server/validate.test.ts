import { describe, expect, test } from "vite-plus/test";
import { parseReport, parseSubscribe } from "./validate.ts";

describe("parseSubscribe", () => {
  const good = { endpoint: "https://push.example/abc", keys: { p256dh: "k", auth: "a" } };

  test("accepts a PushSubscription JSON", () => {
    expect(parseSubscribe({ subscription: good, userAgent: "ua" })?.subscription.endpoint).toBe(
      good.endpoint,
    );
  });

  test.each([
    null,
    {},
    { subscription: { ...good, endpoint: "http://push.example/abc" } },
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

  test("rejects an unknown event and a result without stages", () => {
    expect(parseReport({ event: "nope" })).toBeNull();
    expect(parseReport({ event: "result", result: { pushId: "x" } })).toBeNull();
  });
});

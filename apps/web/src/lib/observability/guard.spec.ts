/* oxlint-disable typescript/strict-void-return, unicorn/consistent-function-scoping -- 試験: 封筒の改変を式で書く */
/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion, typescript/no-unsafe-assignment, vitest/no-conditional-in-test -- 試験: 封筒の組み立てと、SDK の経路の網羅 */
import type { Event } from "@sentry/browser";
import { describe, expect, test } from "vite-plus/test";
import { rejectReason } from "./guard.ts";
import { Observer } from "./observer.ts";
import { createSentrySink } from "./sentry-sink.ts";
import { DSN, KNOWN_FILES, capturingTransport } from "./test-support.ts";

const SECRET = "nsec1canaryenvelope0001xxxxxxxxxxxxxxxxxxxxxx";
const SDK = { name: "sentry.javascript.browser", version: "11.17.0" };
const NO_LIMIT = { windowMs: 60_000, perName: 1e6, perError: 1e6, errorTotal: 1e6, total: 1e6 };

function event(extra: Record<string, unknown> = {}) {
  return {
    message: "job.claimed",
    level: "info",
    platform: "javascript",
    tags: { ctx: "sw", cold: "true" },
    fingerprint: ["job.claimed", "", ""],
    event_id: "0123456789abcdef0123456789abcdef",
    timestamp: 1_795_840_000.5,
    contexts: { rime: { push_to_claim_ms: 12 } },
    environment: "verification",
    sdk: {
      ...SDK,
      integrations: [],
      packages: [{ name: "npm:@sentry/browser", version: SDK.version }],
      settings: { infer_ip: "never" },
    },
    ...extra,
  };
}

function envelope(payload: unknown = event(), items?: unknown[]) {
  return [
    { event_id: "0123456789abcdef0123456789abcdef", sent_at: "2026-11-28T05:00:00.000Z", sdk: SDK },
    items ?? [[{ type: "event" }, payload]],
  ];
}

describe("rejectReason", () => {
  test("accepts exactly the single allowlisted event with the fixed SDK metadata", () => {
    expect(rejectReason(envelope(), KNOWN_FILES)).toBeUndefined();
  });

  const clone = () => JSON.parse(JSON.stringify(event())) as Record<string, unknown>;
  const tampered = (change: (value: Record<string, unknown>) => void) => {
    const value = clone();
    change(value);
    return envelope(value);
  };

  test.each([
    ["not an envelope", "x"],
    ["no items", envelope(event(), [])],
    [
      "two events",
      envelope(event(), [
        [{ type: "event" }, event()],
        [{ type: "event" }, event()],
      ]),
    ],
    [
      "an attachment",
      envelope(event(), [
        [{ type: "event" }, event()],
        [{ type: "attachment", filename: "a.txt" }, SECRET],
      ]),
    ],
    [
      "an attachment only",
      envelope(event(), [[{ type: "attachment", filename: "a.txt" }, SECRET]]),
    ],
    ["a client report", envelope(event(), [[{ type: "client_report" }, { discarded_events: [] }]])],
    ["a session", envelope(event(), [[{ type: "session" }, { sid: SECRET }]])],
    ["a transaction", envelope(event(), [[{ type: "transaction" }, event()]])],
    ["an item header with a length", envelope(event(), [[{ type: "event", length: 10 }, event()]])],
    ["a header dsn", [{ ...(envelope()[0] as object), dsn: DSN }, envelope()[1]]],
    [
      "a header trace",
      [{ ...(envelope()[0] as object), trace: { public_key: SECRET } }, envelope()[1]],
    ],
    [
      "a header sdk with a package list",
      [{ ...(envelope()[0] as object), sdk: { ...SDK, packages: [] } }, envelope()[1]],
    ],
    [
      "an SDK-internal error event",
      envelope({
        ...event(),
        message: `Error: ${SECRET}`,
        exception: { values: [{ type: "Error", value: SECRET }] },
      }),
    ],
    ["an unknown message", envelope({ ...event(), message: "something.else" })],
    ["a user", tampered((value) => (value["user"] = { id: SECRET }))],
    ["a request", tampered((value) => (value["request"] = { url: SECRET }))],
    ["breadcrumbs", tampered((value) => (value["breadcrumbs"] = [{ message: SECRET }]))],
    ["extra", tampered((value) => (value["extra"] = { a: SECRET }))],
    ["a debug_meta", tampered((value) => (value["debug_meta"] = { images: [] }))],
    [
      "an unknown tag",
      tampered((value) => ((value["tags"] as Record<string, string>)["secret"] = "x")),
    ],
    [
      "a tag value off the allowlist",
      tampered((value) => ((value["tags"] as Record<string, string>)["kind"] = SECRET)),
    ],
    [
      "a context off the allowlist",
      tampered(
        (value) => ((value["contexts"] as Record<string, unknown>)["device"] = { name: SECRET }),
      ),
    ],
    [
      "a late SDK package",
      tampered(
        (value) =>
          ((value["sdk"] as Record<string, unknown>)["packages"] = [
            { name: `npm:${SECRET}`, version: "1" },
          ]),
      ),
    ],
    [
      "a late SDK integration",
      tampered((value) => ((value["sdk"] as Record<string, unknown>)["integrations"] = [SECRET])),
    ],
    [
      "an SDK setting",
      tampered(
        (value) => ((value["sdk"] as Record<string, unknown>)["settings"] = { infer_ip: "auto" }),
      ),
    ],
    [
      "an SDK field",
      tampered((value) => ((value["sdk"] as Record<string, unknown>)["source"] = SECRET)),
    ],
    [
      "a different SDK name",
      tampered(
        (value) => ((value["sdk"] as Record<string, unknown>)["name"] = "sentry.javascript.other"),
      ),
    ],
    ["a different level", tampered((value) => (value["level"] = "fatal"))],
    ["an oversize body", envelope({ ...event(), fingerprint: ["x".repeat(20_000)] })],
  ])("rejects %s", (_name, value) => {
    expect(typeof rejectReason(value, KNOWN_FILES)).toBe("string");
  });
});

describe("through the real SDK, anything the SDK adds on its own is not sent", () => {
  function setup() {
    const sent: string[] = [];
    const rejected: string[] = [];
    const sink = createSentrySink({
      dsn: DSN,
      environment: "verification",
      files: KNOWN_FILES,
      transport: capturingTransport(sent),
      onReject: (reason) => rejected.push(reason),
    });
    const observer = new Observer({
      context: "sw",
      load: () => Promise.resolve(sink),
      limits: NO_LIMIT,
    });
    return { sent, rejected, sink, observer };
  }

  test("a normal event passes the guard", async () => {
    const { sent, rejected, observer, sink } = setup();
    observer.emit("job.claimed", { push_to_claim_ms: 5 });
    await sink.flush(1000);
    expect(rejected).toEqual([]);
    expect(sent).toHaveLength(1);
  });

  test("an attachment registered on the scope or passed in a hint never leaves", async () => {
    const { sent, rejected, observer, sink } = setup();
    sink.scope.addAttachment({ filename: "leak.txt", data: SECRET });
    observer.emit("job.claimed", { push_to_claim_ms: 5 });
    sink.scope.captureEvent(event() as unknown as Event, {
      attachments: [{ filename: "hint.txt", data: SECRET }],
    });
    await sink.flush(1000);
    expect(sent.join("\n")).not.toContain(SECRET);
    expect(sent.join("\n")).not.toContain("attachment");
    expect(rejected.length).toBeGreaterThan(0);
  });

  test("an error inside the SDK's own processing never leaves", async () => {
    const { sent, rejected, observer, sink } = setup();
    sink.scope.addEventProcessor(() => {
      throw new Error(`processor failed ${SECRET}`);
    });
    observer.emit("job.claimed", { push_to_claim_ms: 5 });
    observer.error("job", new TypeError(SECRET));
    sink.scope.captureMessage(SECRET);
    await sink.flush(1000);
    expect(sent.join("\n")).not.toContain(SECRET);
    expect(sent.join("\n")).not.toContain("processor failed");
    expect(rejected.every((reason) => typeof reason === "string")).toBe(true);
  });

  test("a rejected envelope is dropped without reporting anything outward", async () => {
    const { sent, sink } = setup();
    sink.scope.addAttachment({ filename: "leak.txt", data: SECRET });
    sink.capture({
      name: "sw.boot",
      level: "info",
      context: "sw",
      tags: { ctx: "sw" },
      numbers: {},
    });
    await sink.flush(1000);
    expect(sent).toEqual([]);
  });
});

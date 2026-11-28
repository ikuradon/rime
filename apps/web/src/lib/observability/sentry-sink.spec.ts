/* oxlint-disable vitest/no-conditional-in-test, vitest/valid-expect, eslint/max-lines, typescript/no-base-to-string -- 試験: 失敗した項目名の表示・条件つきの検査・ループの中の待ち・fetch の差し替え */
/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion, typescript/no-unsafe-assignment -- 試験: 敵対的な入力の網羅と、封筒の JSON の検査 */
import type { Event } from "@sentry/browser";
import { describe, expect, test, vi } from "vite-plus/test";
import { Observer } from "./observer.ts";
import { createSentrySink, type SentrySink } from "./sentry-sink.ts";
import {
  ALL_FORBIDDEN_TEXT,
  DSN,
  FORBIDDEN,
  KNOWN_FILES,
  capturingTransport,
  sentEnvelopes,
} from "./test-support.ts";

const NO_LIMIT = { windowMs: 60_000, perName: 1e6, perError: 1e6, errorTotal: 1e6, total: 1e6 };

function setup() {
  const sent: string[] = [];
  const sink = createSentrySink({
    dsn: DSN,
    environment: "verification",
    files: KNOWN_FILES,
    transport: capturingTransport(sent),
  });
  const observer = new Observer({
    context: "sw",
    load: () => Promise.resolve(sink),
    limits: NO_LIMIT,
  });
  return { sent, sink, observer };
}

function hostileError(text: string): Error {
  const error = new Error(text, { cause: new Error(text) });
  Object.assign(error, { code: text, extra: text, status: text, detail: { text } });
  error.name = text;
  error.stack = [
    `${error.name}: ${text}`,
    `    at ${text} (https://app.example.invalid/_app/immutable/chunks/${text}.js?k=${text}#${text}:1:2)`,
    `    at handler (https://app.example.invalid/service-worker.js?v=${text}#${text}:10:20)`,
  ].join("\n");
  return error;
}

/** SDK の経路をすべて使って、許可リストを通さずに `text` を流し込む。 */
function attack(sink: SentrySink, observer: Observer, text: string): void {
  const { scope } = sink;
  const error = hostileError(text);
  observer.error("push", error);
  observer.error(text, error);
  observer.emit("job.timeline", {
    attempt: text,
    cold: text,
    mode: text,
    outcome: text,
    claim: text,
    push_to_claim_ms: text,
    approval_wait_ms: text,
    lease_renews: text,
    notification_failed: text,
    [text]: text,
  });
  observer.emit("click.timeline", { steps: text, outcome: text, attempt: text });
  observer.emit("push.received", { kind: text, since_boot_ms: text });
  scope.captureException(error);
  scope.captureMessage(text);
  scope.captureMessage(text, "error");
  scope.addBreadcrumb({ message: text, category: text, data: { url: text, body: text } });
  scope.setUser({ id: text, ip_address: text, email: text, username: text });
  scope.setTag(text, text);
  scope.setTag("error_type", text);
  scope.setExtra(text, text);
  scope.setContext("request", { url: text });
  scope.setContext("rime", { evil: text, duration_ms: text });
  scope.captureException(error);
  const event = {
    message: text,
    level: "fatal",
    logger: text,
    transaction: text,
    server_name: text,
    release: text,
    dist: text,
    environment: text,
    modules: { [text]: "1.0.0" },
    fingerprint: [text],
    user: { id: text, ip_address: text, email: text },
    request: {
      url: `https://app.example.invalid/confirm?${text}#${text}`,
      headers: { Authorization: text, Cookie: text },
      cookies: { session: text },
      query_string: text,
      data: text,
    },
    extra: { text, nested: { text } },
    tags: { error_type: text, where: text, ctx: text, [text]: text },
    contexts: {
      rime: { duration_ms: 5, evil: text, [text]: 1 },
      device: { name: text },
      trace: { trace_id: text },
    },
    breadcrumbs: [{ message: text, data: { text } }],
    sdk: { name: text, version: text, packages: [{ name: text, version: text }] },
    exception: {
      values: [
        {
          type: text,
          value: text,
          mechanism: { type: text, data: { text } },
          stacktrace: {
            frames: [
              {
                filename: `https://app.example.invalid/${text}.js?${text}#${text}`,
                abs_path: text,
                function: text,
                module: text,
                vars: { text },
                context_line: text,
                pre_context: [text],
                post_context: [text],
                lineno: 3,
                colno: 4,
              },
            ],
          },
        },
      ],
    },
  } as unknown as Event;
  scope.captureEvent(event);
  scope.captureEvent({ ...event, message: "sw.error" });
  scope.captureEvent({ ...event, message: "job.timeline" });
}

describe("nothing forbidden reaches the envelope, through every channel", () => {
  test.each(FORBIDDEN)("$name", async ({ canary, text }) => {
    const { sent, sink, observer } = setup();
    attack(sink, observer, text);
    await sink.flush(1000);
    expect(sent.length).toBeGreaterThan(0);
    const wire = sent.join("\n");
    expect(wire).not.toContain(canary);
    expect(wire).not.toContain(text);
    // 個々の断片（URL のクエリ・フラグメントなど）も残らない。
    for (const piece of text.split(/[\s?#=&,:"{}/]+/u).filter((part) => part.length >= 12)) {
      expect(wire).not.toContain(piece);
    }
  });

  test("all categories at once", async () => {
    const { sent, sink, observer } = setup();
    attack(sink, observer, ALL_FORBIDDEN_TEXT);
    for (const { text } of FORBIDDEN) attack(sink, observer, text);
    await sink.flush(1000);
    const wire = sent.join("\n");
    for (const { canary, name } of FORBIDDEN) {
      expect(wire, name).not.toContain(canary);
    }
  });
});

describe("what the envelope does contain", () => {
  const eventKeys = new Set([
    "event_id",
    "timestamp",
    "platform",
    "level",
    "message",
    "tags",
    "fingerprint",
    "contexts",
    "environment",
    "sdk",
    "exception",
  ]);

  test("only allowlisted fields, with no user, request, breadcrumbs, extra or IP", async () => {
    const { sent, sink, observer } = setup();
    attack(sink, observer, ALL_FORBIDDEN_TEXT);
    observer.emit("job.timeline", {
      attempt: "11111111-2222-4333-8444-555555555555",
      cold: true,
      mode: "automatic",
      outcome: "decided",
      claim: "ok",
      push_to_claim_ms: 120,
      claim_to_end_ms: 900,
      push_to_end_ms: 1020,
      lease_renews: 1,
    });
    observer.error("push", new TypeError("ignored message"));
    await sink.flush(1000);
    const envelopes = sentEnvelopes(sent) as [
      Record<string, unknown>,
      [Record<string, unknown>, Event][],
    ][];
    expect(envelopes.length).toBeGreaterThan(0);
    for (const [header, items] of envelopes) {
      expect(Object.keys(header).every((key) => ["event_id", "sent_at", "sdk"].includes(key))).toBe(
        true,
      );
      for (const [itemHeader, payload] of items) {
        expect(itemHeader["type"]).toBe("event");
        expect(Object.keys(payload).every((key) => eventKeys.has(key))).toBe(true);
        expect(payload.platform).toBe("javascript");
        expect(payload.message).toMatch(/^(?:sw|page|job|push|click|shared)\.[a-z_]+$/u);
        for (const absent of [
          "user",
          "request",
          "breadcrumbs",
          "extra",
          "server_name",
          "release",
          "transaction",
          "modules",
          "logger",
        ])
          expect(payload).not.toHaveProperty(absent);
        expect(Object.keys(payload.contexts ?? {}).every((key) => key === "rime")).toBe(true);
        for (const frame of payload.exception?.values?.[0]?.stacktrace?.frames ?? []) {
          expect(
            Object.keys(frame).every((key) =>
              ["filename", "function", "lineno", "colno"].includes(key),
            ),
          ).toBe(true);
        }
      }
    }
    const timeline = envelopes
      .flatMap(([, items]) => items.map(([, payload]) => payload))
      .find(
        (payload) =>
          payload.message === "job.timeline" &&
          payload.contexts?.["rime"]?.["push_to_end_ms"] === 1020,
      );
    expect(timeline?.tags).toMatchObject({
      ctx: "sw",
      mode: "automatic",
      outcome: "decided",
      cold: "true",
    });
    expect(timeline?.contexts?.["rime"]).toMatchObject({
      push_to_claim_ms: 120,
      claim_to_end_ms: 900,
      lease_renews: 1,
    });
    const failure = envelopes
      .flatMap(([, items]) => items.map(([, payload]) => payload))
      .find(
        (payload) => payload.message === "sw.error" && payload.tags?.["error_type"] === "TypeError",
      );
    expect(failure?.exception?.values?.[0]).toMatchObject({ type: "TypeError", value: "push" });
    expect(JSON.stringify(failure)).not.toContain("ignored message");
  });

  test("an error stack keeps only known file names and positions, never function names", async () => {
    const { sent, sink, observer } = setup();
    const error = new RangeError("secret-looking message");
    error.stack = [
      "RangeError: secret-looking message",
      "    at decode (https://app.example.invalid/_app/immutable/chunks/BhsCxku8.js?x=1#y:10:20)",
      "    at https://app.example.invalid/service-worker.js:3:4",
    ].join("\n");
    observer.error("job", error);
    await sink.flush(1000);
    const payload = (sentEnvelopes(sent)[0] as [unknown, [unknown, Event][]])[1][0]?.[1];
    expect(payload?.exception?.values?.[0]?.stacktrace?.frames).toEqual([
      { filename: "service-worker.js", lineno: 3, colno: 4 },
      { lineno: 10, colno: 20 },
    ]);
    expect(sent.join()).not.toContain("app.example.invalid");
  });
});

describe("the SDK collects nothing on its own", () => {
  test("creating the SDK and using the page sends nothing", async () => {
    const fetchSpy = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(null, { status: 200 })),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const sent: string[] = [];
    const sink = createSentrySink({
      dsn: DSN,
      environment: "verification",
      files: KNOWN_FILES,
      transport: capturingTransport(sent),
    });
    // 自動のパンくず（console・fetch）・グローバルなエラーの捕捉・性能・セッションは動かない。
    // oxlint-disable-next-line eslint/no-console -- 試験: console の自動収集がないことを確かめる
    console.error("nsec1canary-console-0099");
    await fetch("https://app.example.invalid/api?token=canary-fetch-0099").catch(() => {});
    await sink.flush(500);
    expect(sent).toEqual([]);
    sink.capture({
      name: "sw.boot",
      level: "info",
      context: "sw",
      tags: { ctx: "sw" },
      numbers: { ready_ms: 5 },
    });
    await sink.flush(500);
    expect(sent).toHaveLength(1);
    expect(sent.join()).not.toContain("canary-console-0099");
    expect(sent.join()).not.toContain("canary-fetch-0099");
    expect(sent.join()).not.toContain("breadcrumbs");
    expect(sentEnvelopes(sent)).toHaveLength(1);
    vi.unstubAllGlobals();
  });

  test("the real transport posts only to the DSN origin, without cookies or a referrer", async () => {
    const fetchSpy = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(null, { status: 200 })),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const sink = createSentrySink({ dsn: DSN, environment: "verification", files: KNOWN_FILES });
    sink.capture({
      name: "sw.boot",
      level: "info",
      context: "sw",
      tags: { ctx: "sw" },
      numbers: {},
    });
    await sink.flush(1000);
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(0);
    for (const [url, init] of fetchSpy.mock.calls) {
      expect(String(url)).toMatch(/^https:\/\/sentry\.example\.invalid\/api\/7\/envelope\//u);
      expect(init?.credentials).toBe("omit");
      expect(init?.referrerPolicy).toBe("no-referrer");
      expect(init?.redirect).toBe("error");
    }
    vi.unstubAllGlobals();
  });
});

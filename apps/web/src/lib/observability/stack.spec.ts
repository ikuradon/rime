/* oxlint-disable eslint/max-lines-per-function, vitest/no-conditional-expect, typescript/no-unsafe-type-assertion, typescript/no-unnecessary-type-assertion -- 試験: 短い合成値を各欄に一つずつ入れる */
/* oxlint-disable vitest/no-conditional-in-test, vitest/valid-expect -- 試験: 短い合成値を一つずつ各欄に入れる */
import type { Event } from "@sentry/browser";
import { describe, expect, test } from "vite-plus/test";
import { Observer } from "./observer.ts";
import { createSentrySink } from "./sentry-sink.ts";
import { DSN, KNOWN_FILES, capturingTransport, sentEnvelopes } from "./test-support.ts";

const NO_LIMIT = { windowMs: 60_000, perName: 1e6, perError: 1e6, errorTotal: 1e6, total: 1e6 };
// それぞれ単独で、識別子・ファイル名・IP の形に合う短い値（ラベルも記号も空白もない）。
const TOKENS = [
  "s3cr3tT0ken",
  "abcd1234",
  "hunter2",
  "deadbeefcafe",
  "203.0.113.77",
  "192.168.0.10",
  "a1b2c3d4e5f6a7b8",
  "Tok3n_with_under",
  "nsec1x",
];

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

function errorWithStack(stack: string): Error {
  const error = new Error("m");
  error.stack = stack;
  return error;
}

describe("a short synthetic value alone in any stack field is not sent", () => {
  test.each(TOKENS)("%s (real stack text, through the observer)", async (token) => {
    const { sent, sink, observer } = setup();
    const lines = [
      `    at ${token} (https://app.example.invalid/service-worker.js:11:12)`,
      `    at fn (https://app.example.invalid/${token}.js:21:22)`,
      `    at fn (https://app.example.invalid/_app/${token}.mjs?v=${token}#${token}:31:32)`,
      `    at fn (https://app.example.invalid/service-worker.js?${token}:41:42)`,
      `    at ${token}.method (service-worker.js:51:52)`,
      `${token}@https://app.example.invalid/${token}.js:61:62`,
      `    at https://app.example.invalid/${token}:71:72`,
      `    at https://app.example.invalid/service-worker.js:81:82`,
    ];
    observer.error("job", errorWithStack(`Error: x\n${lines.join("\n")}`));
    await sink.flush(1000);
    expect(sent.length).toBe(1);
    expect(sent.join("\n")).not.toContain(token);
    const payload = (sentEnvelopes(sent)[0] as [unknown, [unknown, Event][]])[1][0]?.[1];
    const frames = payload?.exception?.values?.[0]?.stacktrace?.frames ?? [];
    expect(frames.length).toBeGreaterThan(0);
    for (const frame of frames) {
      expect(Object.keys(frame).every((key) => ["filename", "lineno", "colno"].includes(key))).toBe(
        true,
      );
      if (frame.filename !== undefined) expect(frame.filename).toBe("service-worker.js");
    }
  });

  test.each(TOKENS)("%s (hostile frame objects sent straight to the SDK)", async (token) => {
    const { sent, sink } = setup();
    const fields = [
      "filename",
      "abs_path",
      "function",
      "module",
      "context_line",
      "raw_function",
      "debug_id",
      "image_addr",
      "symbol",
    ];
    const frames = fields.map((field, index) => ({
      [field]: field === "filename" || field === "abs_path" ? `${token}.js` : token,
      lineno: index + 1,
      colno: index + 2,
    }));
    frames.push(
      { filename: token, lineno: 90, colno: 91 },
      { filename: `service-worker.js?${token}`, lineno: 92, colno: 93 },
    );
    sink.scope.captureEvent({
      message: "sw.error",
      tags: { ctx: "sw", where: "job", error_type: "Error" },
      exception: { values: [{ type: "Error", value: "job", stacktrace: { frames } }] },
    } as unknown as Event);
    await sink.flush(1000);
    expect(sent.length).toBe(1);
    expect(sent.join("\n")).not.toContain(token);
    const payload = (sentEnvelopes(sent)[0] as [unknown, [unknown, Event][]])[1][0]?.[1];
    const out = payload?.exception?.values?.[0]?.stacktrace?.frames ?? [];
    expect(out.map(({ lineno }) => lineno)).toContain(90);
    expect(out.find(({ lineno }) => lineno === 92)?.filename).toBe("service-worker.js");
  });

  test("a page file name is accepted only when it is in the build's list; any other becomes the fixed 'page'", async () => {
    const sent: string[] = [];
    const sink = createSentrySink({
      dsn: DSN,
      environment: "verification",
      files: { known: () => new Set(["BhsCxku8.js"]), other: "page" },
      transport: capturingTransport(sent),
    });
    const observer = new Observer({
      context: "page",
      load: () => Promise.resolve(sink),
      limits: NO_LIMIT,
    });
    observer.error(
      "window",
      errorWithStack(
        "Error: x\n    at a (https://app.example.invalid/_app/immutable/chunks/BhsCxku8.js:1:2)\n    at b (https://app.example.invalid/_app/immutable/chunks/Zq9Lm2Xp.js:3:4)",
      ),
    );
    await sink.flush(1000);
    const payload = (sentEnvelopes(sent)[0] as [unknown, [unknown, Event][]])[1][0]?.[1];
    expect(payload?.exception?.values?.[0]?.stacktrace?.frames).toEqual([
      { filename: "page", lineno: 3, colno: 4 },
      { filename: "BhsCxku8.js", lineno: 1, colno: 2 },
    ]);
    expect(sent.join()).not.toContain("Zq9Lm2Xp");
  });
});

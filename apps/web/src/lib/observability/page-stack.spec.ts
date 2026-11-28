/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion, vitest/no-conditional-in-test -- 試験: ページの実際の読み込み経路（設定・一覧・実 SDK・モックの送信口） */
import type { Event } from "@sentry/browser";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { loadSink } from "./loader.ts";

const DSN = "https://publickey@sentry.example.invalid/7";
const CHUNK = "BhsCxku8.js";
// 同一オリジンの、スクリプトではない取得（画像・fetch）や、アプリの成果物ではない名前。合成の IP とトークンを含む。
const HOSTILE = [
  "203.0.113.77.js",
  "s3cr3tT0ken.js",
  "192.168.0.10.png",
  "token-a1b2c3.json",
  "api",
  "service-worker.js",
];

let posts: string[] = [];

function install(manifest: Response | Error) {
  posts = [];
  vi.stubGlobal("RIME_OBS_BUILD", true);
  vi.stubGlobal("RIME_OBS_DSN", DSN);
  // 実行時に集めた記録（Resource Timing）に、同一オリジンの取得として合成の名前が載っている。使われてはならない。
  vi.stubGlobal("location", { origin: "https://app.example.invalid" });
  vi.stubGlobal("performance", {
    now: () => 0,
    getEntriesByType: () =>
      [...HOSTILE, CHUNK].map((name) => ({
        name: `https://app.example.invalid/${name}`,
        initiatorType: name.endsWith(".js") ? "script" : "fetch",
      })),
  });
  vi.stubGlobal("fetch", (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url === "/rime-obs.json") return Promise.resolve(new Response('{"enabled":true}'));
    if (url === "/rime-obs-files.json")
      return manifest instanceof Error
        ? Promise.reject(manifest)
        : Promise.resolve(manifest.clone());
    posts.push(typeof init?.body === "string" ? init.body : "");
    return Promise.resolve(new Response("{}", { status: 200 }));
  });
}

async function frames(): Promise<{ filename?: string; lineno?: number }[]> {
  const sink = await loadSink("page");
  if (sink === null) throw new Error("the page sink was not created");
  const lines = [CHUNK, ...HOSTILE].map(
    (name, index) => `    at fn (https://app.example.invalid/${name}:${index + 1}:1)`,
  );
  sink.capture({
    name: "page.error",
    level: "error",
    context: "page",
    tags: { ctx: "page", where: "window", error_type: "Error" },
    numbers: {},
    error: { where: "window", stack: `Error: x\n${lines.join("\n")}` },
  });
  await sink.flush(1000);
  expect(posts).toHaveLength(1);
  const body = posts.join("\n");
  for (const secret of ["203.0.113.77", "s3cr3tT0ken", "192.168.0.10", "token-a1b2c3"]) {
    expect(body).not.toContain(secret);
  }
  const payload = JSON.parse(body.split("\n")[2] ?? "{}") as Event;
  return payload.exception?.values?.[0]?.stacktrace?.frames ?? [];
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("page stack file names come only from the build's list", () => {
  test("a listed build artifact keeps its name; everything else is the fixed 'page'", async () => {
    install(new Response(JSON.stringify({ v: 1, files: [CHUNK, "entry.start.B2x_.js"] })));
    const out = await frames();
    // SDK のフレームは古い順。先頭の行（CHUNK）が最後に来る。
    expect(out.map(({ filename }) => filename)).toEqual([...HOSTILE.map(() => "page"), CHUNK]);
    expect(out.map(({ lineno }) => lineno)).toEqual([7, 6, 5, 4, 3, 2, 1]);
  });

  test.each([
    ["a missing file", new Response("", { status: 404 })],
    ["an HTML fallback", new Response("<!doctype html>", { status: 200 })],
    ["an empty list", new Response(JSON.stringify({ v: 1, files: [] }))],
    ["a malformed list", new Response(JSON.stringify({ v: 1, files: [CHUNK, "../x.js"] }))],
    ["a list of the wrong shape", new Response(JSON.stringify({ files: CHUNK }))],
    ["a network failure", new TypeError("offline")],
  ])("fails closed for %s: every frame is 'page'", async (_name, manifest) => {
    install(manifest);
    const out = await frames();
    expect(out).toHaveLength(7);
    expect(new Set(out.map(({ filename }) => filename))).toEqual(new Set(["page"]));
  });
});

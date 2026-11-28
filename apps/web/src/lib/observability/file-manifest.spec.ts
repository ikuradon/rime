/* oxlint-disable vitest/no-conditional-in-test -- 試験: 呼び出しの引数の取り出し */
import { describe, expect, test, vi } from "vite-plus/test";
import { FILE_MANIFEST_PATH, loadFileManifest, parseFileManifest } from "./file-manifest.ts";

const manifest = (files: unknown, v: unknown = 1) => JSON.stringify({ v, files });

describe("parseFileManifest", () => {
  test("reads the build's list of JS files", () => {
    expect([...parseFileManifest(manifest(["BhsCxku8.js", "entry.start.B2x_.js"]))]).toEqual([
      "BhsCxku8.js",
      "entry.start.B2x_.js",
    ]);
  });

  test.each([
    ["not JSON", "<!doctype html>"],
    ["an array", "[]"],
    ["null", "null"],
    ["no version", JSON.stringify({ files: ["a.js"] })],
    ["another version", manifest(["a.js"], 2)],
    ["no files", JSON.stringify({ v: 1 })],
    ["files not an array", manifest("a.js")],
    ["an empty list", manifest([])],
    ["a non-string entry", manifest(["a.js", 5])],
    ["a path", manifest(["a.js", "dir/b.js"])],
    ["a non-JS file", manifest(["a.js", "pic.png"])],
    ["a query", manifest(["a.js?x=1"])],
    ["a space", manifest(["a b.js"])],
    ["too many entries", manifest(Array.from({ length: 5000 }, (_, i) => `c${i}.js`))],
    ["a huge body", manifest(["a.js"]) + " ".repeat(300_000)],
  ])("is empty (fail-closed) for %s", (_name, text) => {
    expect(parseFileManifest(text).size).toBe(0);
  });

  test("one malformed entry makes the whole list untrusted", () => {
    expect(parseFileManifest(manifest(["good.js", "nsec1abc/../x.js"])).size).toBe(0);
  });
});

describe("loadFileManifest", () => {
  test("reads the same-origin file without cookies, caches or redirects", async () => {
    const fetchFn = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response(manifest(["a.js"]), { status: 200 })),
    );
    expect([...(await loadFileManifest(fetchFn))]).toEqual(["a.js"]);
    const [url, init] = fetchFn.mock.calls[0] ?? [];
    expect(url).toBe(FILE_MANIFEST_PATH);
    expect(init).toMatchObject({ cache: "no-store", credentials: "omit", redirect: "error" });
  });

  test("is empty when the file is missing, HTML, or the fetch fails", async () => {
    expect(
      (await loadFileManifest(() => Promise.resolve(new Response("", { status: 404 })))).size,
    ).toBe(0);
    expect(
      (await loadFileManifest(() => Promise.resolve(new Response("<html>", { status: 200 })))).size,
    ).toBe(0);
    expect((await loadFileManifest(() => Promise.reject(new TypeError("offline")))).size).toBe(0);
  });
});

/* oxlint-disable vitest/valid-expect -- 試験: 失敗した本文の表示 */
/* oxlint-disable vitest/no-conditional-in-test -- 試験: 失敗した項目名の表示・条件つきの検査・ループの中の待ち */
import { describe, expect, test, vi } from "vite-plus/test";
import { RUNTIME_CONFIG_PATH, loadRuntimeConfig, parseRuntimeConfig } from "./runtime-config.ts";

describe("parseRuntimeConfig", () => {
  test("is enabled only by a literal true", () => {
    expect(parseRuntimeConfig('{"enabled":true}')).toEqual({ environment: "verification" });
    expect(parseRuntimeConfig('{"enabled":true,"environment":"iphone-1"}')).toEqual({
      environment: "iphone-1",
    });
    for (const text of [
      "",
      "{}",
      "[]",
      "null",
      "<!doctype html>",
      '{"enabled":"true"}',
      '{"enabled":1}',
      '{"enabled":false}',
      `{"enabled":true,"pad":"${"x".repeat(2000)}"}`,
    ]) {
      expect(parseRuntimeConfig(text), text.slice(0, 20)).toBeNull();
    }
  });

  test("falls back for an environment name that is not a plain label", () => {
    for (const environment of ["Has Space", "https://x.example.invalid", "a".repeat(40), 5]) {
      expect(parseRuntimeConfig(JSON.stringify({ enabled: true, environment }))).toEqual({
        environment: "verification",
      });
    }
  });
});

describe("loadRuntimeConfig", () => {
  test("reads the same-origin file without cookies or caches", async () => {
    const fetchFn = vi.fn<typeof fetch>(() =>
      Promise.resolve(new Response('{"enabled":true}', { status: 200 })),
    );
    expect(await loadRuntimeConfig(fetchFn)).toEqual({ environment: "verification" });
    const [url, init] = fetchFn.mock.calls[0] ?? [];
    expect(url).toBe(RUNTIME_CONFIG_PATH);
    expect(init).toMatchObject({ cache: "no-store", credentials: "omit", redirect: "error" });
  });

  test("is disabled when the file is missing, an HTML fallback, or the fetch fails", async () => {
    expect(
      await loadRuntimeConfig(() => Promise.resolve(new Response("nope", { status: 404 }))),
    ).toBeNull();
    expect(
      await loadRuntimeConfig(() =>
        Promise.resolve(new Response("<!doctype html><html>", { status: 200 })),
      ),
    ).toBeNull();
    expect(await loadRuntimeConfig(() => Promise.reject(new TypeError("offline")))).toBeNull();
  });
});

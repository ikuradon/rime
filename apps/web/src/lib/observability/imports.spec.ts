/* oxlint-disable vitest/no-conditional-in-test, vitest/valid-expect, typescript/no-unnecessary-type-assertion -- 試験: 失敗した項目名の表示・条件つきの検査・ループの中の待ち */
import { describe, expect, test } from "vite-plus/test";

// SDK を読み込めるのは sentry-sink.ts だけ（型の import は除く）。それ以外から SDK を import すると、
// 無効のビルドのバンドルに SDK が入りうる。動的 import できるのは loader.ts だけ。
const sources = import.meta.glob(["../../**/*.ts", "../../**/*.svelte"], {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const SDK_IMPORT = /^\s*import\s+(?!type\b)[^;]*?from\s+["']@sentry\//mu;
const SDK_SIDE_EFFECT_IMPORT = /^\s*import\s+["']@sentry\//mu;
const SDK_DYNAMIC = /import\(\s*["']@sentry\//u;
const SINK_IMPORT = /import\(\s*["'][^"']*sentry-sink(?:\.ts)?["']\s*\)/u;
const SINK_STATIC = /from\s+["'][^"']*sentry-sink(?:\.ts)?["']/u;

describe("the Sentry SDK stays behind one dynamic import", () => {
  const files = Object.entries(sources).filter(([path]) => !path.endsWith(".spec.ts"));

  test("scans the application sources", () => {
    expect(files.length).toBeGreaterThan(100);
  });

  test("only sentry-sink.ts imports the SDK at runtime", () => {
    const offenders = files
      .filter(
        ([, text]) =>
          SDK_IMPORT.test(text) || SDK_SIDE_EFFECT_IMPORT.test(text) || SDK_DYNAMIC.test(text),
      )
      .map(([path]) => path);
    expect(offenders).toEqual(["./sentry-sink.ts"]);
  });

  test("only loader.ts loads sentry-sink.ts, and only dynamically", () => {
    const loaders = files.filter(([, text]) => SINK_IMPORT.test(text)).map(([path]) => path);
    expect(loaders).toEqual(["./loader.ts"]);
    const statics = files.filter(([, text]) => SINK_STATIC.test(text)).map(([path]) => path);
    expect(statics).toEqual([]);
  });

  test("the dynamic import is guarded by the build flag", () => {
    const loader = files.find(([path]) => path === "./loader.ts")?.[1] ?? "";
    expect(loader.indexOf("if (!RIME_OBS_BUILD) return")).toBeGreaterThan(-1);
    expect(loader.indexOf("if (!RIME_OBS_BUILD)")).toBeLessThan(loader.indexOf("import("));
  });

  test("every entry point checks the build flag itself", () => {
    for (const name of ["worker.ts", "page.ts", "loader.ts"]) {
      const text = files.find(([path]) => path === `./${name}`)?.[1] ?? "";
      expect(text, name).toContain("declare const RIME_OBS_BUILD: boolean;");
      expect(text, name).toContain("!RIME_OBS_BUILD");
    }
  });
});

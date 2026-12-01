import { expect, test } from "vite-plus/test";
import type { Plugin } from "vite-plus";
import { isRecord } from "./error.ts";
import { validateJobProtocol } from "./protocol-build.ts";

function resolve(plugin: Plugin, value: string | undefined): void {
  const hook = plugin.configResolved;
  if (typeof hook !== "function") throw new TypeError("Missing configResolved hook");
  // The hook reads only the resolved env.
  Reflect.apply(hook, undefined, [
    { env: value === undefined ? {} : { VITE_RIME_JOB_PROTOCOL: value } },
  ]);
}

// L118 の L1（I6 §1 の 1・F1）: Web・SW・キットのビルドは、同じ検査で版の値を受け入れるか拒否する。
test.each([undefined, "1", "2"])("a build with VITE_RIME_JOB_PROTOCOL=%s is accepted", (value) => {
  expect(() => {
    resolve(validateJobProtocol(), value);
  }).not.toThrow();
});

test.each(["0", "3", "", "02", "shared", "legacy"])(
  "a build with VITE_RIME_JOB_PROTOCOL=%j is refused",
  (value) => {
    expect(() => {
      resolve(validateJobProtocol(), value);
    }).toThrow("VITE_RIME_JOB_PROTOCOL must be 1 or 2");
  },
);

function pluginNames(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap((entry) => pluginNames(entry));
  return isRecord(value) ? [value["name"]] : [];
}

/** The plugins of a Vite config module's default export (an object or a config function). */
function pluginsOf(exported: unknown): unknown[] {
  const config: unknown =
    typeof exported === "function"
      ? Reflect.apply(exported, undefined, [{ command: "build", mode: "production" }])
      : exported;
  return isRecord(config) ? pluginNames(config["plugins"]) : [];
}

// The web config also builds the service worker (SvelteKit `serviceWorker`), so Web and SW share
// one resolved env; the kit is a separate Vite build and must register the same check.
test("the web and kit Vite configs both register the protocol check", async () => {
  const web: { default: unknown } = await import("../../../vite.config.ts");
  const kit: { default: unknown } = await import("../../../../kit/vite.config.ts");
  expect(pluginsOf(web.default)).toContain("rime-job-protocol");
  expect(pluginsOf(kit.default)).toContain("rime-job-protocol");
});

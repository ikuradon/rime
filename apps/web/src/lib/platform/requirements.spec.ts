/* oxlint-disable typescript/no-extraneous-class, eslint/max-classes-per-file, eslint/max-lines-per-function, typescript/strict-void-return, typescript/no-unsafe-type-assertion -- 環境の差し替え（fake） */
import { describe, expect, it } from "vite-plus/test";
import { REQUIREMENTS, UNSUPPORTED_BODY, missingFeatures } from "./requirements.ts";

const full = (): Record<string, unknown> => ({
  Promise,
  AbortSignal,
  Array,
  String,
  PushManager: class {},
  Notification: class {},
  indexedDB: { open: () => null },
  BroadcastChannel: class {},
  WebAssembly,
  crypto: { subtle: {}, randomUUID: () => "x" },
  navigator: { serviceWorker: { register: () => null }, locks: { request: () => null } },
  registration: { showNotification: () => Promise.resolve() },
});

describe("missingFeatures", () => {
  it("全部ある環境では何も足りない扱いにならない", () => {
    expect(missingFeatures(full(), "page")).toEqual([]);
    expect(missingFeatures(full(), "worker")).toEqual([]);
    expect(missingFeatures(globalThis as Record<string, unknown>, "worker")).toContain(
      "showNotification",
    );
  });

  it.each(REQUIREMENTS.flatMap((r) => r.scopes.map((scope) => [r.id, scope] as const)))(
    "%s（%s）が無ければ検出する",
    (id, scope) => {
      const g = full();
      const drop: Record<string, () => void> = {
        "Promise.withResolvers": () => (g["Promise"] = {}),
        "AbortSignal.any": () => (g["AbortSignal"] = { timeout: () => 0 }),
        "AbortSignal.timeout": () => (g["AbortSignal"] = { any: () => 0 }),
        "Service Worker": () => (g["navigator"] = { locks: { request: () => null } }),
        "Array.toSorted": () => (g["Array"] = { prototype: { findLast: () => 0 } }),
        "Array.findLast": () => (g["Array"] = { prototype: { toSorted: () => 0 } }),
        "String.isWellFormed": () => (g["String"] = { prototype: {} }),
        "AbortSignal.throwIfAborted": () =>
          (g["AbortSignal"] = { any: () => 0, timeout: () => 0, prototype: {} }),
        "Web Push": () => delete g["PushManager"],
        Notification: () => delete g["Notification"],
        showNotification: () => (g["registration"] = {}),
        IndexedDB: () => delete g["indexedDB"],
        "Web Locks": () => (g["navigator"] = { serviceWorker: { register: () => null } }),
        BroadcastChannel: () => delete g["BroadcastChannel"],
        "crypto.subtle": () => (g["crypto"] = {}),
        WebAssembly: () => delete g["WebAssembly"],
      };
      drop[id]?.();
      expect(missingFeatures(g, scope)).toContain(id);
    },
  );

  it.each([
    [
      "serviceWorker.register",
      { serviceWorker: {}, locks: { request: () => null } },
      "Service Worker",
    ],
    ["locks.request", { serviceWorker: { register: () => null }, locks: {} }, "Web Locks"],
  ])("%s が無ければ、オブジェクトがあっても検出する", (_name, navigator, id) => {
    expect(missingFeatures({ ...full(), navigator }, "page")).toContain(id);
  });

  it("indexedDB.open が無ければ検出する", () => {
    expect(missingFeatures({ ...full(), indexedDB: {} }, "worker")).toContain("IndexedDB");
  });

  it("文言に版を書く", () => {
    expect(UNSUPPORTED_BODY).toContain("17.4");
    // 対応済みの版でも出うる（Safari のタブなど）ので、更新と、ホーム画面からの起動を分けて案内する。
    expect(UNSUPPORTED_BODY).toContain("17.4 より前");
    expect(UNSUPPORTED_BODY).toContain("ホーム画面");
  });
});

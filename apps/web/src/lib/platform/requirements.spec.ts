/* oxlint-disable typescript/no-extraneous-class, eslint/max-classes-per-file, typescript/strict-void-return, typescript/no-unsafe-type-assertion -- 環境の差し替え（fake） */
import { describe, expect, it } from "vite-plus/test";
import { REQUIREMENTS, UNSUPPORTED_BODY, missingFeatures } from "./requirements.ts";

const full = (): Record<string, unknown> => ({
  Promise,
  AbortSignal,
  PushManager: class {},
  Notification: class {},
  indexedDB: {},
  BroadcastChannel: class {},
  WebAssembly,
  crypto: { subtle: {}, randomUUID: () => "x" },
  navigator: { serviceWorker: {}, locks: {} },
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
        "Service Worker": () => (g["navigator"] = { locks: {} }),
        "Web Push": () => delete g["PushManager"],
        Notification: () => delete g["Notification"],
        showNotification: () => (g["registration"] = {}),
        IndexedDB: () => delete g["indexedDB"],
        "Web Locks": () => (g["navigator"] = { serviceWorker: {} }),
        BroadcastChannel: () => delete g["BroadcastChannel"],
        "crypto.subtle": () => (g["crypto"] = {}),
        WebAssembly: () => delete g["WebAssembly"],
      };
      drop[id]?.();
      expect(missingFeatures(g, scope)).toContain(id);
    },
  );

  it("文言に版を書く", () => {
    expect(UNSUPPORTED_BODY).toContain("17.4");
  });
});

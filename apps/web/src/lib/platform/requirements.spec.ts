/* oxlint-disable typescript/no-extraneous-class, eslint/max-classes-per-file, eslint/max-lines-per-function, typescript/strict-void-return, typescript/no-unsafe-type-assertion -- 環境の差し替え（fake） */
import { describe, expect, it } from "vite-plus/test";
import {
  REQUIREMENTS,
  UNSUPPORTED_BODY,
  isStandalone,
  missingFeatures,
  unsupportedReason,
} from "./requirements.ts";

const full = (): Record<string, unknown> => ({
  Promise,
  AbortSignal,
  Array,
  String,
  structuredClone,
  PushManager: class {
    getSubscription(): null {
      return null;
    }
    subscribe(): null {
      return null;
    }
  },
  PushSubscription: class {
    toJSON(): null {
      return null;
    }
    unsubscribe(): null {
      return null;
    }
  },
  Notification: Object.assign(() => null, { requestPermission: () => null }),
  indexedDB: { open: () => null },
  BroadcastChannel: class {},
  WebAssembly: { instantiate: () => null, Module: () => null, Instance: () => null },
  crypto: { subtle: { digest: () => null }, randomUUID: () => "x", getRandomValues: () => null },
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
        "String.isWellFormed": () => (g["String"] = { prototype: {} }),
        "AbortSignal.throwIfAborted": () =>
          (g["AbortSignal"] = { any: () => 0, timeout: () => 0, prototype: {} }),
        "PushManager.getSubscription": () =>
          (g["PushManager"] = class {
            subscribe(): null {
              return null;
            }
          }),
        "PushManager.subscribe": () =>
          (g["PushManager"] = class {
            getSubscription(): null {
              return null;
            }
          }),
        "PushSubscription.toJSON": () =>
          (g["PushSubscription"] = class {
            unsubscribe(): null {
              return null;
            }
          }),
        "PushSubscription.unsubscribe": () =>
          (g["PushSubscription"] = class {
            toJSON(): null {
              return null;
            }
          }),
        "Notification.requestPermission": () => (g["Notification"] = class {}),
        structuredClone: () => delete g["structuredClone"],
        showNotification: () => (g["registration"] = {}),
        IndexedDB: () => delete g["indexedDB"],
        "Web Locks": () => (g["navigator"] = { serviceWorker: { register: () => null } }),
        BroadcastChannel: () => delete g["BroadcastChannel"],
        "crypto.subtle.digest": () =>
          (g["crypto"] = { subtle: {}, randomUUID: () => "x", getRandomValues: () => null }),
        "crypto.randomUUID": () =>
          (g["crypto"] = { subtle: { digest: () => null }, getRandomValues: () => null }),
        "crypto.getRandomValues": () =>
          (g["crypto"] = { subtle: { digest: () => null }, randomUUID: () => "x" }),
        "WebAssembly.instantiate": () =>
          (g["WebAssembly"] = { Module: () => null, Instance: () => null }),
        "WebAssembly.Module": () =>
          (g["WebAssembly"] = { instantiate: () => null, Instance: () => null }),
        "WebAssembly.Instance": () =>
          (g["WebAssembly"] = { instantiate: () => null, Module: () => null }),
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

// iOS の Safari のタブ: Push と Notification がない。ホーム画面に追加すれば使える。
const safariTab = (): Record<string, unknown> => {
  const g = full();
  delete g["PushManager"];
  delete g["PushSubscription"];
  delete g["Notification"];
  return g;
};
const standalone = (g: Record<string, unknown>): Record<string, unknown> => ({
  ...g,
  navigator: { ...(g["navigator"] as object), standalone: true },
});

describe("unsupportedReason", () => {
  it("そろっていれば null", () => {
    expect(unsupportedReason(full())).toBeNull();
  });

  it("タブで Push だけが足りないときはホーム画面への追加の案内", () => {
    expect(unsupportedReason(safariTab())).toBe("install");
  });

  it("display-mode が standalone なら、Push が足りないのは版の問題", () => {
    const g = { ...safariTab(), matchMedia: () => ({ matches: true }) };
    expect(isStandalone(g)).toBe(true);
    expect(unsupportedReason(g)).toBe("version");
  });

  it("ホーム画面のアプリで Push が足りないのは版の問題", () => {
    expect(unsupportedReason(standalone(safariTab()))).toBe("version");
  });

  it("Push 以外も足りなければ、タブでも版の問題", () => {
    const g = safariTab();
    g["Promise"] = {};
    expect(unsupportedReason(g)).toBe("version");
  });

  it("PushManager はあってメソッドだけが欠けるのは、タブでも版の問題", () => {
    const g = full();
    g["PushSubscription"] = class {};
    expect(unsupportedReason(g)).toBe("version");
  });

  it("matchMedia が投げても落ちない", () => {
    const g = {
      ...safariTab(),
      matchMedia: () => {
        throw new Error("x");
      },
    };
    expect(isStandalone(g)).toBe(false);
    expect(unsupportedReason(g)).toBe("install");
  });
});

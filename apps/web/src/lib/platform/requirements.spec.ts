/* oxlint-disable eslint/max-lines, typescript/no-extraneous-class, eslint/max-classes-per-file, eslint/max-lines-per-function, typescript/strict-void-return, typescript/no-unsafe-type-assertion -- 環境の差し替え（fake） */
import { describe, expect, it } from "vite-plus/test";
import {
  REQUIREMENTS,
  SAFARI_TAB_ROUTES,
  UNSUPPORTED_BODY,
  allowedInSafariTab,
  isAppleMobile,
  isStandalone,
  missingFeatures,
  standaloneState,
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
  Notification: Object.assign(() => null, {
    prototype: { navigate: "" },
    requestPermission: () => null,
  }),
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
        "Notification.navigate": () => (g["Notification"] = {}),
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
    expect(UNSUPPORTED_BODY).toContain("18.5");
    // 対応済みの版でも出うる（Safari のタブなど）ので、更新と、ホーム画面からの起動を分けて案内する。
    expect(UNSUPPORTED_BODY).toContain("18.5 より前");
    expect(UNSUPPORTED_BODY).toContain("ホーム画面");
  });
});

// iOS の Safari のタブ: Push と Notification がない。ホーム画面に追加すれば使える。
const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 27_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.3 Mobile/15E148 Safari/604.1";
const MAC =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15";
const IPAD_DESKTOP_UNKNOWN_VERSION = MAC.replace("Version/18.5 ", "");
const withAgent = (
  g: Record<string, unknown>,
  userAgent: string,
  maxTouchPoints = 0,
): Record<string, unknown> => ({
  ...g,
  navigator: { ...(g["navigator"] as object), userAgent, maxTouchPoints, standalone: false },
});
const safariTab = (agent = IPHONE, touch = 5): Record<string, unknown> => {
  const g = withAgent(full(), agent, touch);
  delete g["PushManager"];
  delete g["PushSubscription"];
  delete g["Notification"];
  return g;
};
const standalone = (g: Record<string, unknown>): Record<string, unknown> => ({
  ...g,
  navigator: { ...(g["navigator"] as object), standalone: true },
});

/** 一つのプロパティだけを、読むと例外を投げる getter にする（ほかの要件は保つ）。 */
const throwing = (target: object, key: string): void => {
  Object.defineProperty(target, key, {
    configurable: true,
    get: () => {
      throw new Error(key);
    },
  });
};

describe("unsupportedReason", () => {
  it.each([
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X)", "version"],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X)", null],
    [IPHONE, null],
    [MAC.replace("18.5", "18.4"), "version"],
    [MAC, null],
    ["Mozilla/5.0 Chrome/149.0.0.0 Safari/537.36", null],
    ["Mozilla/5.0 HeadlessChrome/149.0.0.0 Safari/537.36", null],
    ["Mozilla/5.0 (iPad) AppleWebKit/605.1.15", "version"],
  ] as const)("falls back to the platform version for %s", (agent, expected) => {
    const notification = Object.assign(() => null, { requestPermission: () => null });
    expect(unsupportedReason(withAgent({ ...full(), Notification: notification }, agent))).toBe(
      expected,
    );
  });

  it("uses the exposed WebKit capability if the version is unavailable", () => {
    expect(
      unsupportedReason(withAgent(full(), "Mozilla/5.0 (iPad) AppleWebKit/605.1.15")),
    ).toBeNull();
  });

  it("rejects an iPad with a known version below the minimum even when navigate is exposed", () => {
    const g = standalone(withAgent(full(), MAC.replace("18.5", "18.4"), 5));
    expect(isAppleMobile(g)).toBe(true);
    expect(unsupportedReason(g)).toBe("version");
  });

  it("detects navigate on an iPad with a desktop UA and no version", () => {
    const g = standalone(withAgent(full(), IPAD_DESKTOP_UNKNOWN_VERSION, 5));
    expect(isAppleMobile(g)).toBe(true);
    expect(unsupportedReason(g)).toBeNull();
  });

  it("shows the version guidance when an iPad has no version and navigate is absent", () => {
    const notification = Object.assign(() => null, { requestPermission: () => null });
    const g = standalone(
      withAgent({ ...full(), Notification: notification }, IPAD_DESKTOP_UNKNOWN_VERSION, 5),
    );
    expect(isAppleMobile(g)).toBe(true);
    expect(missingFeatures(g, "page")).toEqual(["Notification.navigate"]);
    expect(unsupportedReason(g)).toBe("version");
  });

  it("shows the version guidance when the iPad's version and navigate cannot be read", () => {
    const g = standalone(withAgent(full(), IPAD_DESKTOP_UNKNOWN_VERSION, 5));
    throwing(g, "Notification");
    expect(isAppleMobile(g)).toBe(true);
    expect(unsupportedReason(g)).toBe("version");
  });

  it("prompts an iPad tab to install when navigate is exposed without a version and only Push is missing", () => {
    const g = safariTab(IPAD_DESKTOP_UNKNOWN_VERSION, 5);
    g["Notification"] = { prototype: { navigate: "" } };
    expect(isAppleMobile(g)).toBe(true);
    expect(unsupportedReason(g)).toBe("install");
  });

  it("uses version guidance in an iPad tab when the version and Notification are both unavailable", () => {
    const g = safariTab(IPAD_DESKTOP_UNKNOWN_VERSION, 5);
    expect(isAppleMobile(g)).toBe(true);
    expect(unsupportedReason(g)).toBe("version");
  });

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
    const g = withAgent(full(), IPHONE, 5);
    g["PushSubscription"] = class {};
    expect(unsupportedReason(g)).toBe("version");
  });

  it("デスクトップの Safari では、ホーム画面の案内を出さない", () => {
    const g = safariTab(MAC, 0);
    expect(isAppleMobile(g)).toBe(false);
    expect(unsupportedReason(g)).toBe("version");
  });

  it("デスクトップ表示の iPad（Macintosh の UA でタッチ点が 2 以上）は iOS として扱う", () => {
    const g = safariTab(MAC, 5);
    expect(isAppleMobile(g)).toBe(true);
    expect(unsupportedReason(g)).toBe("install");
  });

  it("UA が読めなければ版の案内に戻す", () => {
    const g = safariTab();
    g["navigator"] = { ...(g["navigator"] as object), userAgent: undefined };
    expect(unsupportedReason(g)).toBe("version");
  });

  it("PushManager が読めない（getter が投げる）ときは版の案内", () => {
    const g = safariTab();
    throwing(g, "PushManager");
    expect(() => unsupportedReason(g)).not.toThrow();
    expect(unsupportedReason(g)).toBe("version");
  });

  it("navigator.standalone が読めず display-mode も確かめられないときは版の案内", () => {
    const g = safariTab();
    const navigator = { ...(g["navigator"] as object) };
    throwing(navigator, "standalone");
    g["navigator"] = navigator;
    expect(standaloneState(g)).toBe("unknown");
    expect(unsupportedReason(g)).toBe("version");
  });

  it("navigator.standalone が読めなくても display-mode が false なら追加の案内", () => {
    const g: Record<string, unknown> = { ...safariTab(), matchMedia: () => ({ matches: false }) };
    const navigator = { ...(g["navigator"] as object) };
    throwing(navigator, "standalone");
    g["navigator"] = navigator;
    expect(standaloneState(g)).toBe("no");
    expect(unsupportedReason(g)).toBe("install");
  });

  it("userAgent・maxTouchPoints が読めないときは版の案内", () => {
    for (const key of ["userAgent", "maxTouchPoints"]) {
      const g = safariTab(MAC, 5);
      const navigator = { ...(g["navigator"] as object) };
      throwing(navigator, key);
      g["navigator"] = navigator;
      expect(() => unsupportedReason(g)).not.toThrow();
      expect(unsupportedReason(g)).toBe("version");
    }
  });

  it("matchMedia の getter が投げても、navigator.standalone が false なら追加の案内", () => {
    const g = safariTab();
    throwing(g, "matchMedia");
    expect(unsupportedReason(g)).toBe("install");
  });

  it("matchMedia の呼び出しが投げても落ちない（navigator.standalone が false なら追加の案内）", () => {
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

// t460: キットで復旧した Safari のタブが開ける画面。完全一致で比べる（前方一致・後ろの文字・末尾の / を許さない）。
describe("allowedInSafariTab", () => {
  it.each(["/recover", "/devices"])("%s は開ける", (path) => {
    expect(allowedInSafariTab(path)).toBe(true);
  });

  it.each([
    "/",
    "",
    "/confirm",
    "/connect",
    "/clients",
    "/history",
    "/join",
    "/register",
    "/settings",
    "/settings/notifications",
    "/diagnostics",
    "/recover/x",
    "/recover/",
    "/devices/",
    "/devicesx",
    "/recoverx",
    "/x/devices",
    "/Devices",
  ])("%s は開けない", (path) => {
    expect(allowedInSafariTab(path)).toBe(false);
  });

  it("一覧は復旧と端末の画面だけ", () => {
    expect(SAFARI_TAB_ROUTES).toEqual(["/recover", "/devices"]);
  });
});

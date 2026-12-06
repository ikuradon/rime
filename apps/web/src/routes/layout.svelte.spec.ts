/* oxlint-disable typescript/no-extraneous-class, eslint/max-classes-per-file -- 環境の差し替え（fake） */
import { cleanup, render, screen, within } from "@testing-library/svelte";
import { createRawSnippet } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { confirmUrl } from "../lib/ui/confirm-contract.ts";

const register = vi.hoisted(() =>
  vi.fn<(url: string, options: unknown) => Promise<void>>(() => Promise.resolve()),
);
const init = vi.hoisted(() => vi.fn<() => Promise<void>>(() => Promise.resolve()));
const goto = vi.hoisted(() =>
  vi.fn<(url: string, opts?: { replace?: boolean }) => Promise<void>>(() => Promise.resolve()),
);
const fixtures = vi.hoisted(() => ({
  app: {
    phase: "loading",
    account: undefined as { api: { protocol: number } } | undefined,
  },
  page: { url: new URL("https://rime.example/register"), route: { id: "/register" } },
  pending: undefined as string | undefined,
  autoNavigate: undefined as ((path: string) => void) | undefined,
}));
vi.mock("../lib/ui/app.svelte.ts", () => ({
  app: Object.assign(fixtures.app, { init, close: () => {} }),
}));
vi.mock("$app/state", () => ({ page: fixtures.page }));
vi.mock("../lib/ui/shared-navigation.ts", () => ({
  watchSharedApprovals: (
    _account: unknown,
    navigate: (path: string) => void,
    banner: (count: number, url: string | undefined) => void,
  ) => {
    fixtures.autoNavigate = navigate;
    banner(2, fixtures.pending);
    return { stop() {}, recheck() {} };
  },
}));
vi.mock("$app/navigation", () => ({ afterNavigate: () => {}, goto }));
const surfaces = vi.hoisted(() => vi.fn<(surface: string, head: unknown) => void>());
vi.mock("../lib/ui/approval-diagnostics.ts", async (actual) => ({
  ...(await actual<object>()),
  reportApprovalSurface: surfaces,
}));
vi.mock("$app/paths", () => ({ resolve: (path: string) => path, asset: (path: string) => path }));

import Layout from "./+layout.svelte";
import { pageDocument } from "../lib/ui/approval-diagnostics.ts";
import { holdAutoNavigation } from "../lib/ui/sheet/auto-navigation.svelte.ts";
import { WorkerDiagnostics } from "../lib/worker/diagnostics.ts";

const children = createRawSnippet(() => ({ render: () => "<p>本体の画面</p>" }));

beforeEach(() => {
  init.mockClear();
  register.mockClear();
  goto.mockReset();
  fixtures.autoNavigate = undefined;
  fixtures.app.phase = "loading";
  fixtures.app.account = undefined;
  fixtures.page.url = new URL("https://rime.example/register");
  fixtures.pending = undefined;
});
afterEach(() => {
  cleanup();
  history.replaceState({}, "", "/");
  vi.unstubAllGlobals();
});

function stubFull(
  subscription: Record<string, unknown> = {},
  manager: Record<string, unknown> = {},
): void {
  vi.stubGlobal(
    "PushSubscription",
    Object.assign(function () {}, {
      prototype: { toJSON: () => null, unsubscribe: () => null, ...subscription },
    }),
  );
  vi.stubGlobal(
    "PushManager",
    Object.assign(function () {}, {
      prototype: { getSubscription: () => null, subscribe: () => null, ...manager },
    }),
  );
  vi.stubGlobal(
    "Notification",
    Object.assign(() => null, { prototype: { navigate: "" }, requestPermission: () => null }),
  );
  vi.stubGlobal("indexedDB", { open: () => null });
  vi.stubGlobal(
    "BroadcastChannel",
    class extends EventTarget {
      postMessage() {}
      close() {}
    },
  );
  vi.stubGlobal("navigator", {
    serviceWorker: {
      addEventListener: () => {},
      removeEventListener: () => {},
      controller: null,
      register,
    },
    locks: { request: () => null },
  });
  vi.stubGlobal("crypto", {
    subtle: { digest: () => null },
    randomUUID: () => "x",
    getRandomValues: () => null,
  });
}

test("機能が足りなければ専用の画面を出し、起動も本体の画面も始めない", () => {
  stubFull();
  vi.stubGlobal("AbortSignal", { timeout: () => 0 });
  render(Layout, { children, params: {}, data: {} });
  expect(screen.getByRole("heading").textContent).toBe("この iOS では使えません");
  expect(screen.getByRole("alert").textContent).toContain("18.5");
  expect(screen.queryByText("本体の画面")).toBeNull();
  expect(init).not.toHaveBeenCalled();
  expect(register).not.toHaveBeenCalled();
});

test("全部そろっていれば今までどおり起動して本体を出す", () => {
  stubFull();
  render(Layout, { children, params: {}, data: {} });
  expect(screen.getByText("本体の画面")).toBeTruthy();
  expect(init).toHaveBeenCalledOnce();
  expect(register).toHaveBeenCalledOnce();
  expect(register.mock.calls[0]?.[0]).toBe("/service-worker.js");
});

test("ページの読み込みが終わる前は登録せず、load のあとに一度だけ登録する（従来の自動登録と同じ時機）", () => {
  stubFull();
  const state = vi.spyOn(document, "readyState", "get").mockReturnValue("loading");
  render(Layout, { children, params: {}, data: {} });
  expect(register).not.toHaveBeenCalled();
  window.dispatchEvent(new Event("load"));
  expect(register).toHaveBeenCalledOnce();
  window.dispatchEvent(new Event("load"));
  expect(register).toHaveBeenCalledOnce();
  state.mockRestore();
});

test.each(["toJSON", "unsubscribe"])(
  "PushSubscription.%s が無ければ専用の画面で、起動も購読も登録も始めない",
  (method) => {
    stubFull({ [method]: undefined });
    render(Layout, { children, params: {}, data: {} });
    expect(screen.getByRole("heading").textContent).toBe("この iOS では使えません");
    expect(init).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
  },
);

test.each(["getSubscription", "subscribe"])(
  "PushManager.%s が無ければ専用の画面で、起動も購読も登録も始めない",
  (method) => {
    stubFull({}, { [method]: undefined });
    render(Layout, { children, params: {}, data: {} });
    expect(screen.getByRole("heading").textContent).toBe("この iOS では使えません");
    expect(init).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
  },
);

test.each(["/", "/devices", "/clients", "/connect", "/history", "/settings"])(
  "承認待ちのリンクが %s に表示され、確認先を指す",
  (path) => {
    stubFull();
    fixtures.app.phase = "ready";
    fixtures.app.account = { api: { protocol: 2 } };
    fixtures.page.url = new URL(path, "https://rime.example");
    fixtures.pending = confirmUrl("a".repeat(64), "b".repeat(64), 2000);
    render(Layout, { children, params: {}, data: {} });
    expect(screen.getByRole("link", { name: "承認待ち 2 件" }).getAttribute("href")).toBe(
      fixtures.pending,
    );
  },
);

const tabs = [
  ["ホーム", "/"],
  ["アプリ", "/clients"],
  ["履歴", "/history"],
  ["端末", "/devices"],
  ["設定", "/settings"],
] as const;

function renderReady(path: string): void {
  stubFull();
  fixtures.app.phase = "ready";
  fixtures.app.account = { api: { protocol: 2 } };
  fixtures.page.url = new URL(path, "https://rime.example");
  render(Layout, { children, params: {}, data: {} });
}

test("the main menu has five tabs: ホーム・アプリ・履歴・端末・設定, in that order", () => {
  renderReady("/");
  const nav = screen.getByRole("navigation", { name: "メインメニュー" });
  const links = within(nav).getAllByRole("link");
  expect(links.map((link) => link.textContent.trim())).toEqual(tabs.map(([label]) => label));
  expect(links.map((link) => link.getAttribute("href"))).toEqual(tabs.map(([, href]) => href));
  expect(links.map((link) => link.getAttribute("aria-current"))).toEqual([
    "page",
    null,
    null,
    null,
    null,
  ]);
});

test.each([
  ["/clients", "アプリ"],
  ["/connect", "アプリ"],
  ["/history", "履歴"],
  ["/devices", "端末"],
  ["/settings", "設定"],
  ["/diagnostics", "設定"],
  ["/settings/notifications", "設定"],
  ["/settings/transfer", "設定"],
])("%s highlights the %s tab", (path, label) => {
  renderReady(path);
  const current = within(screen.getByRole("navigation", { name: "メインメニュー" }))
    .getAllByRole("link")
    .filter((link) => link.getAttribute("aria-current") === "page");
  expect(current.map((link) => link.textContent.trim())).toEqual([label]);
});

test("an automatic move waits until the notification landing finishes", async () => {
  const target = confirmUrl("a".repeat(64), "b".repeat(64), 2000);
  const automatic = confirmUrl("a".repeat(64), "c".repeat(64), 2000);
  const landing = Promise.withResolvers<void>();
  goto.mockReturnValueOnce(landing.promise);
  history.replaceState({}, "", "/#approve&" + target.slice("/confirm?".length));
  renderReady("/");
  expect(location.hash).toBe("");
  expect(goto).toHaveBeenCalledExactlyOnceWith(target, { replace: true });

  expect(fixtures.autoNavigate).toBeDefined();
  fixtures.autoNavigate?.(automatic);
  expect(goto).toHaveBeenCalledTimes(1);

  landing.resolve();
  await landing.promise;
  await Promise.resolve();
  fixtures.autoNavigate?.(automatic);
  expect(goto).toHaveBeenLastCalledWith(automatic);
});

test("R1d-2: the banner reports its surface only while usable, and its link records surface=banner", async () => {
  const local = vi.spyOn(WorkerDiagnostics.prototype, "local").mockImplementation(() => {});
  try {
    fixtures.pending = confirmUrl("a".repeat(64), "b".repeat(64), 2000);
    renderReady("/");
    await Promise.resolve();
    expect(surfaces).toHaveBeenLastCalledWith("banner", { count: 2 });
    // A sheet over the banner (its hold) makes the banner unusable.
    const release = holdAutoNavigation();
    await Promise.resolve();
    expect(surfaces.mock.lastCall?.[0]).toBe("banner");
    expect(surfaces.mock.lastCall?.[1]).toBeUndefined();
    release();
    await Promise.resolve();
    expect(surfaces).toHaveBeenLastCalledWith("banner", { count: 2 });
    screen.getByRole("link", { name: "承認待ち 2 件" }).click();
    expect(local).toHaveBeenCalledWith("confirmation-route-requested", {
      source: "banner",
      surface: "banner",
      route: "home",
      doc: pageDocument,
      job: "b".repeat(64),
    });
  } finally {
    local.mockRestore();
    surfaces.mockClear();
  }
});

test("the confirmation page is a focused screen without the menu", () => {
  renderReady("/confirm");
  expect(screen.queryByRole("navigation", { name: "メインメニュー" })).toBeNull();
  expect(screen.getByText("本体の画面")).toBeTruthy();
});

test("the menu is not offered before the account is ready", () => {
  stubFull();
  fixtures.app.phase = "none";
  fixtures.page.url = new URL("/", "https://rime.example");
  render(Layout, { children, params: {}, data: {} });
  expect(screen.queryByRole("navigation", { name: "メインメニュー" })).toBeNull();
});

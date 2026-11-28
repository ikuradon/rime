/* oxlint-disable typescript/no-extraneous-class, eslint/max-classes-per-file -- 環境の差し替え（fake） */
import { cleanup, render, screen } from "@testing-library/svelte";
import { createRawSnippet } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

const register = vi.hoisted(() =>
  vi.fn<(url: string, options: unknown) => Promise<void>>(() => Promise.resolve()),
);
const init = vi.hoisted(() => vi.fn<() => Promise<void>>(() => Promise.resolve()));
vi.mock("../lib/ui/app.svelte.ts", () => ({
  app: { phase: "loading", init, close: () => {} },
}));
vi.mock("$app/state", () => ({
  page: { url: new URL("https://rime.example/register"), route: { id: "/register" } },
}));
vi.mock("$app/navigation", () => ({ afterNavigate: () => {}, goto: () => Promise.resolve() }));
vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));

import Layout from "./+layout.svelte";

const children = createRawSnippet(() => ({ render: () => "<p>本体の画面</p>" }));

beforeEach(() => {
  init.mockClear();
  register.mockClear();
});
afterEach(() => {
  cleanup();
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
    Object.assign(() => null, { requestPermission: () => null }),
  );
  vi.stubGlobal("indexedDB", { open: () => null });
  vi.stubGlobal("BroadcastChannel", class {});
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
  expect(screen.getByRole("alert").textContent).toContain("17.4");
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

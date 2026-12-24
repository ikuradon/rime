import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

const fixtures = vi.hoisted(() => ({
  app: { kitWait: undefined as object | undefined },
  page: {
    url: new URL("https://rime.example/confirm?job=1"),
    status: 500,
    error: {},
  },
}));
vi.mock("../lib/ui/app.svelte.ts", () => ({ app: fixtures.app }));
vi.mock("$app/state", () => ({ page: fixtures.page }));
vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));

import ErrorPage from "./+error.svelte";

const asked = vi.fn<() => Promise<Response>>(() => Promise.reject(new TypeError("no network")));

beforeEach(() => {
  vi.stubGlobal("fetch", asked);
  localStorage.clear();
  fixtures.app.kitWait = undefined;
  fixtures.page.status = 500;
  fixtures.page.error = { unloaded: true };
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

test("while a kit is being made, nothing loads Rime anew: the page leads back to the kit", () => {
  fixtures.app.kitWait = {};
  render(ErrorPage);
  expect(asked).not.toHaveBeenCalled();
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.getByRole("alert").textContent).toContain("復旧キットを作っている途中");
  expect(screen.getByRole("link", { name: "「端末」を開く" }).getAttribute("href")).toBe(
    "/devices",
  );
});

test("after the last load by itself: the button helps at once, and the page says whether Rime can be reached", async () => {
  localStorage.setItem("rime.reopened-at", [3, 2, 1].map((n) => Date.now() - n * 90_000).join(" "));
  render(ErrorPage);
  expect(screen.getByRole("alert").textContent).toContain(
    "Rime につながったら、「もう一度読み込む」を押してください。",
  );
  expect(await screen.findByText("Rime につながりません。")).toBeTruthy();
  asked.mockResolvedValueOnce(new Response("/_app/immutable/"));
  globalThis.dispatchEvent(new Event("online"));
  expect(await screen.findByText("Rime につながりました。")).toBeTruthy();
});

test("an unknown address is neither a lost connection nor an error in Rime", () => {
  fixtures.page.status = 404;
  fixtures.page.error = {};
  render(ErrorPage);
  expect(screen.getByRole("heading").textContent).toBe("ページが見つかりません");
  expect(screen.queryByRole("button")).toBeNull();
  expect(asked).not.toHaveBeenCalled();
});

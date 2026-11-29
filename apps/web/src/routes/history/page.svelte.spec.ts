import { cleanup, render, screen, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { id, job, NOW, resetFixtures, shared, type Fixtures } from "./test-support.ts";

const fixtures = vi.hoisted((): Fixtures => ({
  app: {},
  page: { url: new URL("https://rime.example/history") },
  pages: [],
  requests: [],
  shared: undefined,
  offline: false,
  catchUpFails: false,
  catchUpHook: undefined,
  catchUpCalls: 0,
}));
vi.mock("$app/state", () => ({ page: fixtures.page }));
vi.mock("../../lib/ui/app.svelte.ts", () => ({ app: fixtures.app }));

const { default: History } = await import("./+page.svelte");

beforeEach(() => {
  resetFixtures(fixtures);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test("signing history lists automatic, confirmed and denied rows with plain labels", async () => {
  fixtures.shared = shared([
    job(1, "automatic", "ok", NOW - 600),
    job(2, "manual", "ok", NOW - 300),
    job(3, "manual", "denied", NOW - 60),
  ]);
  render(History);
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("履歴");
  const list = await screen.findByRole("list", { name: "きょう" });
  const rows = within(list).getAllByRole("listitem");
  expect(rows).toHaveLength(3);
  expect(rows.map((row) => row.textContent?.replaceAll(/\s+/gu, " "))).toEqual([
    expect.stringContaining("拒否"),
    expect.stringContaining("確認して許可"),
    expect.stringContaining("自動"),
  ]);
  // 申告された名前は未検証と一緒に出す
  const [newest] = rows;
  expect(newest?.textContent).toContain("未検証");
  expect(newest?.textContent).toContain("『Example Notes』");
  expect(screen.getByText(/直近 24 時間ぶん/u)).toBeTruthy();
});

test("the filter chips narrow the rows", async () => {
  fixtures.shared = shared([
    job(1, "automatic", "ok", NOW - 600),
    job(3, "manual", "denied", NOW - 60),
  ]);
  render(History);
  const user = userEvent.setup();
  await screen.findByRole("list", { name: "きょう" });
  await user.click(screen.getByRole("button", { name: "自動" }));
  const rows = within(screen.getByRole("list", { name: "きょう" })).getAllByRole("listitem");
  expect(rows).toHaveLength(1);
  expect(rows[0]?.textContent).toContain("自動");
  await user.click(screen.getByRole("button", { name: "拒否" }));
  expect(
    within(screen.getByRole("list", { name: "きょう" })).getAllByRole("listitem"),
  ).toHaveLength(1);
  expect(screen.getByRole("button", { name: "拒否" }).getAttribute("aria-pressed")).toBe("true");
});

test("an account without shared records says so instead of showing an empty history", async () => {
  fixtures.shared = undefined;
  render(History);
  expect(await screen.findByText("この形式のアカウントでは、署名の履歴を出せません")).toBeTruthy();
});

test("N5: approval countdown follows the server clock and removes the expired row", async () => {
  let now = NOW;
  fixtures.clock = () => now;
  const snapshot = shared();
  snapshot.pendingApprovals.set("waiting", {
    record: {
      jobId: id(5),
      client: id(6),
      display: { method: "sign_event" },
      validUntilMax: NOW + 2,
    },
  });
  fixtures.shared = snapshot;
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    render(History);
    expect(await screen.findByText("あと 2 秒")).toBeTruthy();
    now += 1;
    await vi.advanceTimersByTimeAsync(1000);
    expect(screen.getByText("あと 1 秒")).toBeTruthy();
    now += 1;
    await vi.advanceTimersByTimeAsync(1000);
    expect(screen.queryByRole("list", { name: "承認待ち" })).toBeNull();
    expect(screen.getByText("まだ記録がありません")).toBeTruthy();
    expect(fixtures.catchUpCalls).toBe(1);
  } finally {
    cleanup();
    vi.useRealTimers();
  }
});

test("a device that has not registered gets the usual notice", () => {
  fixtures.app["phase"] = "none";
  render(History);
  expect(screen.getByText("登録済みの端末でだけ使えます。")).toBeTruthy();
  expect(screen.queryByRole("tab")).toBeNull();
});

test("every claimed name and device name is drawn as text, never as markup", async () => {
  fixtures.shared = shared([job(1, "automatic", "ok", NOW - 5, "<img src=x onerror=alert(1)>")]);
  render(History);
  await screen.findByRole("list", { name: "きょう" });
  expect(document.querySelector("img[src='x']")).toBeNull();
  expect(screen.getByText("『<img src=x onerror=alert(1)>』")).toBeTruthy();
});

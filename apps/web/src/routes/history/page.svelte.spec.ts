import { cleanup, render, screen, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { id, job, NOW, resetFixtures, shared, type Fixtures } from "./test-support.ts";

const fixtures = vi.hoisted((): Fixtures => ({
  app: {},
  page: { url: new URL("https://rime.example/history") },
  pages: [],
  requests: [],
  asked: [],
  outcomes: new Map(),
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

const completed = (n: number) => ({
  job_id: id(n),
  state: "completed",
  response_fence: 1,
  response_event_id: id(0xe0 + n),
  session_applied: false,
});

test("requests that only the log's candidates record are listed once the server confirms them", async () => {
  const snapshot = shared();
  for (let n = 1; n <= 52; n++) {
    snapshot.historyCandidates.set(id(n), job(n, "automatic", "ok", NOW - n));
    fixtures.outcomes.set(id(n), completed(n));
  }
  fixtures.outcomes.delete(id(2));
  fixtures.shared = snapshot;
  render(History);
  await screen.findByRole("list", { name: "きょう" });
  expect(screen.getAllByRole("listitem")).toHaveLength(49);
  expect(screen.getByText(/結果を確かめられない要求が 1 件あります/u)).toBeTruthy();
  fixtures.outcomes.set(id(2), completed(2));
  await userEvent.setup().click(screen.getByRole("button", { name: /残り 2 件/u }));
  await vi.waitFor(() => {
    expect(screen.getAllByRole("listitem")).toHaveLength(52);
  });
  expect(screen.queryByText(/結果を確かめられない/u)).toBeNull();
  // A final answer is not asked for again: 50, then the one without an answer and the two older ones.
  expect(fixtures.asked).toHaveLength(53);
});

test("a request that could not be checked is never followed by a claim that there is no record", async () => {
  const snapshot = shared();
  snapshot.historyCandidates.set(id(1), job(1, "automatic", "ok", NOW - 60));
  fixtures.shared = snapshot;
  render(History);
  expect(await screen.findByText(/結果を確かめられない要求が 1 件あります/u)).toBeTruthy();
  expect(screen.queryByText("直近 24 時間の記録はありません")).toBeNull();
});

test("a waiting approval is listed before slower answers, and a return meanwhile starts no second batch", async () => {
  const slow = Promise.withResolvers<unknown>();
  const snapshot = shared();
  snapshot.pendingApprovals.set("waiting", {
    record: {
      jobId: id(5),
      client: id(6),
      display: { method: "sign_event" },
      approvalFence: 1,
      validUntilMax: NOW + 3600,
    },
    createdAt: NOW - 10,
  });
  snapshot.historyCandidates.set(id(1), job(1, "automatic", "ok", NOW - 60));
  fixtures.outcomes.set(id(5), {
    job_id: id(5),
    state: "awaiting_approval",
    approval: { fence: 1, deadline: NOW + 60 },
    session_applied: false,
  });
  fixtures.outcomes.set(id(1), slow.promise);
  fixtures.shared = snapshot;
  render(History);
  expect(await screen.findByRole("list", { name: "承認待ち" })).toBeTruthy();
  expect(screen.getByText("結果を確かめています…")).toBeTruthy();

  document.dispatchEvent(new Event("visibilitychange"));
  document.dispatchEvent(new Event("visibilitychange"));
  await new Promise((done) => {
    setTimeout(done, 20);
  });
  expect(fixtures.asked).toEqual([id(5), id(1)]);

  // The return is not lost: one read follows once the batch has ended, and it asks only what can still change.
  slow.resolve(completed(1));
  expect(await screen.findByRole("list", { name: "きょう" })).toBeTruthy();
  await vi.waitFor(() => {
    expect(fixtures.asked).toEqual([id(5), id(1), id(5)]);
  });
  expect(fixtures.catchUpCalls).toBe(2);
  expect(screen.getByRole("list", { name: "承認待ち" })).toBeTruthy();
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
      approvalFence: 1,
      validUntilMax: NOW + 3600,
    },
    createdAt: NOW - 118,
  });
  fixtures.outcomes.set(id(5), {
    job_id: id(5),
    state: "awaiting_approval",
    approval: { fence: 1, deadline: NOW + 2 },
    session_applied: false,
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
    expect(screen.getByText("直近 24 時間の記録はありません")).toBeTruthy();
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

test("t568: a start without the server says so, and not that the device is not registered", () => {
  Object.assign(fixtures.app, {
    phase: "failed",
    failure: "サーバーに接続できません。",
    server: { trouble: undefined },
  });
  render(History);
  expect(screen.getByRole("alert").textContent).toBe("サーバーに接続できません。");
  expect(screen.queryByText("登録済みの端末でだけ使えます。")).toBeNull();
});

test("every claimed name and device name is drawn as text, never as markup", async () => {
  fixtures.shared = shared([job(1, "automatic", "ok", NOW - 5, "<img src=x onerror=alert(1)>")]);
  render(History);
  await screen.findByRole("list", { name: "きょう" });
  expect(document.querySelector("img[src='x']")).toBeNull();
  expect(screen.getByText("『<img src=x onerror=alert(1)>』")).toBeTruthy();
});

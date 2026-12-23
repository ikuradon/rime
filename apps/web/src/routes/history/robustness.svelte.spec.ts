import { cleanup, render, screen, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { freshFactory, holdReadwrites } from "../../lib/storage/test-support.ts";
import { READ_STALLED_NOTICE } from "../../lib/ui/storage-stall.ts";
import {
  fact,
  feedPage,
  heldEvent,
  job,
  NOW,
  policy,
  resetFixtures,
  shared,
  type Fixtures,
} from "./test-support.ts";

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

const openSecurity = async () =>
  userEvent.setup().click(await screen.findByRole("tab", { name: "セキュリティ" }));
const DAY = 86_400;

test("F1: a restore can put the same day in two places; the list still renders, in sequence order", async () => {
  // 昨日の処理を復元の欠落として公開し、今日の事実のあとに証拠が戻る。連番は 1（今日）、2（昨日）、3（今日）。
  fixtures.pages = [
    feedPage(
      [
        fact(1, "device_added", { occurred_at: NOW - 60 }),
        fact(2, "device_revoked", { occurred_at: NOW - DAY }),
        fact(3, "key_imported", { occurred_at: NOW - 30 }),
      ],
      3,
    ),
    feedPage([], 3),
  ];
  render(History);
  await openSecurity();
  const headings = (await screen.findAllByRole("heading", { level: 2 })).map((h) => h.textContent);
  expect(headings).toEqual(["きょう", "きのう", "きょう"]);
  const titles = screen.getAllByRole("list").flatMap((list) =>
    within(list)
      .queryAllByRole("listitem")
      .map((item) => item.querySelector("b")?.textContent),
  );
  expect(titles).toEqual(["nsec を取り込みました", "端末を失効しました", "端末を追加しました"]);
});

test("F2: a time the page cannot show is rejected as a whole, like any other bad response", async () => {
  fixtures.pages = [feedPage([fact(1, "device_added", { occurred_at: 8_640_000_000_001 })], 1)];
  render(History);
  await openSecurity();
  expect(await screen.findByText("サーバの記録を読めませんでした")).toBeTruthy();
  expect(screen.queryByText("端末を追加しました")).toBeNull();
});

test("F2: a held fact whose time is out of range shows 不明 for the time and does not break the list", async () => {
  fixtures.shared = shared([], policy([heldEvent(1, "key_imported", 9e15)]));
  render(History);
  await openSecurity();
  expect(await screen.findByText("nsec を取り込みました")).toBeTruthy();
  const item = screen.getByText("nsec を取り込みました").closest("li");
  expect(item?.querySelector("time")?.textContent).toBe("不明");
  expect(item?.querySelector("time")?.hasAttribute("datetime")).toBe(false);
});

test("F2: the signing history also survives a time out of range", async () => {
  fixtures.shared = shared([job(1, "automatic", "ok", NOW - 5), job(2, "manual", "ok", 9e15)]);
  render(History);
  const times = await screen.findAllByText(/^(不明|\d\d:\d\d)$/u);
  expect(times.map((time) => time.textContent)).toContain("不明");
  expect(screen.getByRole("heading", { name: "日時不明" })).toBeTruthy();
});

test("F3: a device log that cannot be read is told apart from a reconciled empty one", async () => {
  fixtures.shared = shared([], policy([heldEvent(2, "device_added", NOW - 40 * DAY)]));
  fixtures.catchUpFails = true;
  fixtures.pages = [
    feedPage([{ kind: "gap", from_seq: 1, through_seq: 3, reason: "retention" }], 3),
    feedPage([], 3),
  ];
  render(History);
  await openSecurity();
  expect(await screen.findByText("この端末の記録を読めませんでした")).toBeTruthy();
  // サーバの欠落を、端末にとっての欠落とは言い切らない
  expect(screen.getByText("サーバでは、この期間の記録を表示できません")).toBeTruthy();
  expect(screen.getByText(/端末にあるかどうかは分かりません/u)).toBeTruthy();
  expect(screen.queryByText(/保持期間（30 日）を過ぎたため/u)).toBeNull();
  // 再試行すると、端末が持つ事実が出て、欠落はその前後だけになる
  fixtures.catchUpFails = false;
  await userEvent.setup().click(screen.getByRole("button", { name: "端末の記録を読み直す" }));
  expect(await screen.findByText("端末を追加しました")).toBeTruthy();
  expect(screen.queryByText("この端末の記録を読めませんでした")).toBeNull();
  expect(screen.getAllByText(/保持期間（30 日）を過ぎたため/u)).toHaveLength(2);
});

test("F3: an empty feed is not called empty while the device log is unreadable", async () => {
  fixtures.catchUpFails = true;
  render(History);
  await openSecurity();
  expect(await screen.findByText("この端末の記録を読めませんでした")).toBeTruthy();
  expect(screen.queryByText("まだ出来事はありません")).toBeNull();
  expect(screen.getByRole("button", { name: "端末の記録を読み直す" })).toBeTruthy();
});

test("F3: the signing view offers the same retry", async () => {
  fixtures.catchUpFails = true;
  render(History);
  const retry = await screen.findByRole("button", { name: "端末の記録を読み直す" });
  fixtures.catchUpFails = false;
  fixtures.shared = shared([job(1, "automatic", "ok", NOW - 5)]);
  await userEvent.setup().click(retry);
  expect(await screen.findByRole("list", { name: "きょう" })).toBeTruthy();
});

/** 手で完了させる要求。 */
function deferred() {
  const { promise, resolve } = Promise.withResolvers<unknown>();
  return { promise, settle: resolve };
}

test("R1: pressing retry twice runs one read at a time, and a late failure cannot cover a success", async () => {
  fixtures.catchUpFails = true;
  render(History);
  const user = userEvent.setup();
  const retry = await screen.findByRole("button", { name: "端末の記録を読み直す" });
  expect(fixtures.catchUpCalls).toBe(1);
  const first = deferred();
  fixtures.catchUpHook = () => first.promise;
  await user.click(retry);
  // 読み直している間はボタンが押せず、2 回目は始まらない
  expect(screen.getByRole("button", { name: "端末の記録を読み直す" })).toHaveProperty(
    "disabled",
    true,
  );
  await user.click(screen.getByRole("button", { name: "端末の記録を読み直す" }));
  await user.click(screen.getByRole("button", { name: "端末の記録を読み直す" }));
  expect(fixtures.catchUpCalls).toBe(2);
  fixtures.shared = shared([job(1, "automatic", "ok", NOW - 5)]);
  first.settle({ result: "current", snapshot: { shared: fixtures.shared } });
  expect(await screen.findByRole("list", { name: "きょう" })).toBeTruthy();
  expect(screen.queryByRole("alert")).toBeNull();
  // 読み取りが終わったので、古い読み取りはもう残っていない。成功の表示が残る
  expect(fixtures.catchUpCalls).toBe(2);
});

test("R1: a failed retry can be retried again, and the second success replaces the failure", async () => {
  fixtures.catchUpFails = true;
  render(History);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "端末の記録を読み直す" }));
  expect(await screen.findByRole("button", { name: "端末の記録を読み直す" })).toHaveProperty(
    "disabled",
    false,
  );
  expect(fixtures.catchUpCalls).toBe(2);
  fixtures.catchUpFails = false;
  fixtures.shared = shared([job(1, "automatic", "ok", NOW - 5)]);
  await user.click(screen.getByRole("button", { name: "端末の記録を読み直す" }));
  expect(await screen.findByRole("list", { name: "きょう" })).toBeTruthy();
  expect(fixtures.catchUpCalls).toBe(3);
});

test("R1: the security list shares the same single read and shows no stale failure afterwards", async () => {
  fixtures.shared = shared([], policy([heldEvent(1, "key_imported", NOW - 3600)]));
  fixtures.catchUpFails = true;
  render(History);
  const user = userEvent.setup();
  await openSecurity();
  const retry = await screen.findByRole("button", { name: "端末の記録を読み直す" });
  const slow = deferred();
  fixtures.catchUpHook = () => slow.promise;
  await user.click(retry);
  expect(screen.getByRole("button", { name: "端末の記録を読み直す" })).toHaveProperty(
    "disabled",
    true,
  );
  await user.click(screen.getByRole("button", { name: "端末の記録を読み直す" }));
  expect(fixtures.catchUpCalls).toBe(2);
  slow.settle({ result: "current", snapshot: { shared: fixtures.shared } });
  expect(await screen.findByText("nsec を取り込みました")).toBeTruthy();
  expect(screen.queryByText("この端末の記録を読めませんでした")).toBeNull();
});

test("t542: a device log that waits for a storage without an answer is not only 読み込んでいます…", async () => {
  vi.stubGlobal("indexedDB", freshFactory());
  const stall = holdReadwrites("rime");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  fixtures.catchUpHook = () => new Promise(() => {});
  try {
    render(History);
    expect(screen.getByRole("status").textContent).toBe("読み込んでいます…");
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(500);
      expect(screen.getByRole("status").textContent).toBe(READ_STALLED_NOTICE);
    });
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    stall.restore();
  }
});

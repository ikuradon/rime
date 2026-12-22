import { cleanup, render, screen, waitFor, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  cursor,
  fact,
  feedPage,
  heldEvent,
  id,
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

test("security events: plain sentences, device names, and the server-record label", async () => {
  fixtures.pages = [
    feedPage(
      [
        fact(1, "device_added", { target: id(0xb1) }),
        fact(2, "key_imported", { actor: null }),
        fact(3, "transfer_out"),
      ],
      3,
    ),
    feedPage([], 3),
  ];
  render(History);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("tab", { name: "セキュリティ" }));
  const list = await screen.findByRole("list", { name: "きょう" });
  const rows = within(list).getAllByRole("listitem");
  expect(rows.map((row) => row.querySelector("b")?.textContent)).toEqual([
    "鍵が別のアカウントに移りました（出）",
    "nsec を取り込みました",
    "端末を追加しました",
  ]);
  const [, , added] = rows;
  expect(added?.textContent).toContain("仕事用の MacBook");
  expect(added?.textContent).toContain("操作した端末: この端末");
  expect(added?.textContent).toContain("サーバの記録");
  // 画面のどこにも、長い鍵・識別子は出ない
  expect(document.body.textContent).not.toMatch(/[0-9a-f]{20}/u);
  expect(fixtures.requests).toEqual([
    "/v1/security-changes/after/0",
    `/v1/security-changes/after/${cursor(3)}`,
  ]);
});

test("?view=security opens the security list directly", async () => {
  fixtures.page.url = new URL("https://rime.example/history?view=security");
  fixtures.pages = [feedPage([fact(1, "device_revoked")], 1), feedPage([], 1)];
  render(History);
  expect(await screen.findByText("端末を失効しました")).toBeTruthy();
  expect(screen.getByRole("tab", { name: "セキュリティ" }).getAttribute("aria-selected")).toBe(
    "true",
  );
});

test("a retention gap is shown, but not over a fact this device already holds", async () => {
  fixtures.shared = shared([], policy([heldEvent(2, "device_added", NOW - 40 * 86_400)]));
  fixtures.pages = [
    feedPage([{ kind: "gap", from_seq: 1, through_seq: 3, reason: "retention" }], 3),
    feedPage([], 3),
  ];
  render(History);
  await userEvent.setup().click(await screen.findByRole("tab", { name: "セキュリティ" }));
  // 端末が持つ 2 番の事実が出て、欠落は 1 と 3 に分かれる
  expect(await screen.findByText("端末を追加しました")).toBeTruthy();
  expect(screen.getAllByText("この期間の記録は表示できません")).toHaveLength(2);
  expect(screen.getAllByText(/保持期間（30 日）を過ぎたため/u)).toHaveLength(2);
  expect(screen.getAllByText("欠落")).toHaveLength(2);
});

test("a feed with a sequence above 2^53 is rejected as a whole and nothing from it is shown", async () => {
  fixtures.pages = [
    feedPage([fact(1, "device_added")], 1),
    feedPage([fact(2 ** 53, "device_revoked", { occurred_at: NOW })], 2 ** 53),
  ];
  render(History);
  await userEvent.setup().click(await screen.findByRole("tab", { name: "セキュリティ" }));
  expect(await screen.findByText("サーバの記録を読めませんでした")).toBeTruthy();
  expect(screen.queryByText("端末を追加しました")).toBeNull();
  expect(screen.queryByText("端末を失効しました")).toBeNull();
});

test("a reversed gap range is rejected as a whole", async () => {
  fixtures.pages = [
    feedPage(
      [fact(1, "device_added"), { kind: "gap", from_seq: 9, through_seq: 3, reason: "retention" }],
      9,
    ),
  ];
  render(History);
  await userEvent.setup().click(await screen.findByRole("tab", { name: "セキュリティ" }));
  expect(await screen.findByText("サーバの記録を読めませんでした")).toBeTruthy();
  expect(screen.queryByText("この期間の記録は表示できません")).toBeNull();
});

test("when the server cannot be read, the facts this device already holds are still shown", async () => {
  fixtures.shared = shared([], policy([heldEvent(1, "key_imported", NOW - 3600)]));
  fixtures.offline = true;
  render(History);
  await userEvent.setup().click(await screen.findByRole("tab", { name: "セキュリティ" }));
  expect(await screen.findByText("サーバの記録を読めませんでした")).toBeTruthy();
  expect(screen.getByText(/この端末がすでに持っている記録だけ/u)).toBeTruthy();
  expect(screen.getByText("nsec を取り込みました")).toBeTruthy();
});

test("N4: a failed feed can be retried once at a time across tab changes", async () => {
  fixtures.offline = true;
  render(History);
  const user = userEvent.setup();
  const security = screen.getByRole("tab", { name: "セキュリティ" });
  const sign = screen.getByRole("tab", { name: "署名・暗号" });
  await user.click(security);
  const retry = await screen.findByRole("button", { name: "サーバの記録を読み直す" });
  expect(fixtures.requests).toEqual(["/v1/security-changes/after/0"]);

  const first = Promise.withResolvers<unknown>();
  fixtures.offline = false;
  fixtures.feedHook = () => first.promise;
  await user.click(retry);
  expect(retry).toHaveProperty("disabled", true);
  await user.click(retry);
  await user.click(sign);
  await user.click(security);
  expect(fixtures.requests).toEqual([
    "/v1/security-changes/after/0",
    "/v1/security-changes/after/0",
  ]);
  delete fixtures.feedHook;
  fixtures.pages = [feedPage([], 1)];
  first.resolve(feedPage([fact(1, "device_added")], 1));
  expect(await screen.findByText("端末を追加しました")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "サーバの記録を読み直す" })).toBeNull();
  expect(fixtures.requests).toEqual([
    "/v1/security-changes/after/0",
    "/v1/security-changes/after/0",
    `/v1/security-changes/after/${cursor(1)}`,
  ]);
});

test("N4: opening the security tab again during the initial read shares that read", async () => {
  const first = Promise.withResolvers<unknown>();
  fixtures.feedHook = () => first.promise;
  render(History);
  const user = userEvent.setup();
  const security = screen.getByRole("tab", { name: "セキュリティ" });
  await user.click(security);
  await waitFor(() => {
    expect(fixtures.requests).toHaveLength(1);
  });
  await user.click(screen.getByRole("tab", { name: "署名・暗号" }));
  await user.click(security);
  expect(fixtures.requests).toEqual(["/v1/security-changes/after/0"]);
  first.resolve(feedPage([], 0));
  expect(await screen.findByText("まだ出来事はありません")).toBeTruthy();
});

test("an empty security list says so", async () => {
  render(History);
  await userEvent.setup().click(await screen.findByRole("tab", { name: "セキュリティ" }));
  await waitFor(() => {
    expect(screen.getByText("まだ出来事はありません")).toBeTruthy();
  });
  expect(
    screen.getByText(
      /端末が署名して残す記録（権限の取り消しや接続の切断）は、この一覧にはまだ出ません/u,
    ),
  ).toBeTruthy();
});

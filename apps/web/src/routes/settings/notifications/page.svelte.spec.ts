import { cleanup, render, screen, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

const turnOnPush = vi.hoisted(() => vi.fn<() => Promise<void>>(() => Promise.resolve()));
const app = vi.hoisted(() => ({
  phase: "ready",
  push: "granted" as string | undefined,
  turnOnPush,
}));
vi.mock("../../../lib/ui/app.svelte.ts", () => ({ app }));
vi.mock("$app/paths", () => ({
  resolve: (path: string) => path,
  asset: (path: string) => `/${path}`,
}));

const { default: Notifications } = await import("./+page.svelte");
const { NOTICE_ASK } = await import("../../../lib/worker/notice.ts");

beforeEach(() => {
  app.phase = "ready";
  app.push = "granted";
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test("shows the permission state and the two device settings as they actually run", () => {
  render(Notifications);
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("通知");
  expect(screen.getByText("いまの状態: オン")).toBeTruthy();
  const details = screen.getByRole("switch", { name: /通知に詳細を出す/u });
  const automatic = screen.getByRole("switch", { name: /自動処理を通知する/u });
  // この端末の既定（詳細を出す: オン、自動処理: オフ）。変更を保存する仕組みがまだないので、触れない。
  expect(details).toHaveProperty("checked", true);
  expect(automatic).toHaveProperty("checked", false);
  expect(details).toHaveProperty("disabled", true);
  expect(automatic).toHaveProperty("disabled", true);
  expect(details.getAttribute("aria-describedby")).toContain("notify-fixed");
  expect(screen.getByText(/いまは変えられません/u)).toBeTruthy();
});

test("guides iPhone users to the preview setting that decides what the lock screen shows", () => {
  render(Notifications);
  const note = screen.getByRole("note");
  expect(within(note).getByText("iPhone では、プレビューの設定も確かめてください")).toBeTruthy();
  const text = note.textContent.replaceAll(/\s+/gu, " ");
  expect(text).toContain("通知 › Rime › 「プレビューを表示」");
  expect(within(note).getByText("「ロックされていないときのみ」")).toBeTruthy();
  expect(text).toContain("iPhone 側の設定が優先されます");
});

test("the lock-screen examples come from the real notification text", () => {
  render(Notifications);
  const examples = document.querySelectorAll(".lockview .noti");
  expect(examples).toHaveLength(2);
  expect(examples[0]?.textContent).toContain("未検証のアプリ");
  expect(examples[0]?.textContent).toContain("署名の承認が必要です");
  expect(examples[1]?.textContent).toContain(NOTICE_ASK);
  // 例の名前だけ。要求の中身・本文は出さない。
  expect(examples[0]?.textContent).toContain("Example Notes");
  expect(screen.getByText(/要求の本文・秘密・メッセージの本文は、通知に出しません/u)).toBeTruthy();
});

test("offers to turn notifications on only when they have not been decided", async () => {
  app.push = "default";
  render(Notifications);
  await userEvent.setup().click(screen.getByRole("button", { name: "通知を有効にする" }));
  expect(turnOnPush).toHaveBeenCalledTimes(1);
  cleanup();
  app.push = "denied";
  render(Notifications);
  expect(screen.queryByRole("button", { name: "通知を有効にする" })).toBeNull();
  expect(screen.getByText("拒否")).toBeTruthy();
});

test("links back to settings and on to the diagnostics", () => {
  render(Notifications);
  expect(screen.getByRole("link", { name: /設定/u }).getAttribute("href")).toBe("/settings");
  expect(screen.getByRole("link", { name: /通知の診断/u }).getAttribute("href")).toBe(
    "/diagnostics",
  );
});

test("is closed to a device that has not registered", () => {
  app.phase = "none";
  render(Notifications);
  expect(screen.getByText("登録済みの端末でだけ使えます。")).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
});

import { cleanup, render, screen } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

const turnOnPush = vi.hoisted(() => vi.fn<() => Promise<void>>(() => Promise.resolve()));
const app = vi.hoisted(() => ({
  phase: "ready",
  push: "granted" as string | undefined,
  turnOnPush,
}));
const runtime = vi.hoisted(() => ({ protocol: 1 as 1 | 2 }));
vi.mock("../../../lib/ui/app.svelte.ts", () => ({ app }));
vi.mock("../../../lib/ui/runtime.ts", () => ({
  get jobProtocol() {
    return runtime.protocol;
  },
}));
vi.mock("$app/paths", () => ({
  resolve: (path: string) => path,
  asset: (path: string) => `/${path}`,
}));

const { default: Notifications } = await import("./+page.svelte");
const { NOTICE_ASK, NOTICE_JOB } = await import("../../../lib/worker/notice.ts");

beforeEach(() => {
  app.phase = "ready";
  app.push = "granted";
  runtime.protocol = 1;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const examples = () => [...document.querySelectorAll(".lockview .noti")];
const flat = (text: string | null | undefined) => (text ?? "").replaceAll(/\s+/gu, " ");

test("version 1 (the default build): general wording only, no settings, and the pre-processing notice", () => {
  render(Notifications);
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("通知");
  expect(screen.getByText("いまの状態: オン")).toBeTruthy();
  // この版の SW は設定を読まないので、効かないスイッチを出さない
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.getByText("この版では、通知の内容は変えられません")).toBeTruthy();
  const note = flat(document.querySelector("#notify-v1")?.textContent);
  expect(note).toContain("いつも一般の文言");
  expect(note).toContain("確認なしで自動に処理する要求でも、処理の前に、次の一般の通知が出ます");
  const shown = examples().map((example) => flat(example.textContent));
  expect(shown).toHaveLength(2);
  expect(shown[0]).toContain(NOTICE_JOB);
  expect(shown[1]).toContain(NOTICE_ASK);
  // アプリ名・鍵は出ない
  expect(document.body.textContent).not.toContain("Example Notes");
  expect(document.body.textContent).not.toContain("未検証のアプリ");
});

test("version 2: the two switches stay disabled at the SW's defaults, with the version 2 previews", () => {
  runtime.protocol = 2;
  render(Notifications);
  const details = screen.getByRole("switch", { name: /通知に詳細を出す/u });
  const automatic = screen.getByRole("switch", { name: /自動処理を通知する/u });
  expect(details).toHaveProperty("checked", true);
  expect(automatic).toHaveProperty("checked", false);
  expect(details).toHaveProperty("disabled", true);
  expect(automatic).toHaveProperty("disabled", true);
  expect(details.getAttribute("aria-describedby")).toContain("notify-fixed");
  expect(screen.getByText(/いまは変えられません/u)).toBeTruthy();
  const shown = examples().map((example) => flat(example.textContent));
  expect(shown).toHaveLength(2);
  expect(shown[0]).toContain("未検証のアプリ");
  expect(shown[0]).toContain("署名の承認が必要です");
  expect(shown[0]).toContain("Example Notes");
  expect(shown[1]).toContain(NOTICE_ASK);
  expect(screen.queryByText("この版では、通知の内容は変えられません")).toBeNull();
});

test.each([1, 2] as const)(
  "version %i: the iPhone guidance is conditional and says what is unverified",
  (protocol) => {
    runtime.protocol = protocol;
    render(Notifications);
    const note = screen.getByText("iPhone では、プレビューの設定も確かめられます").closest("p");
    const text = flat(note?.textContent);
    expect(text).toContain("通知の一覧に Rime が表示され、「プレビューを表示」の項目があるときは");
    expect(text).toContain("iPhone がロックされている間は内容が隠れます");
    expect(text).toContain("例:「ロックされていないとき」");
    expect(text).toContain("Rime では実機で確かめていません");
    expect(text).toContain("iPhone 側の設定が優先されます");
    expect(text).not.toContain("ロック画面に通知の詳細が出ません");
  },
);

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

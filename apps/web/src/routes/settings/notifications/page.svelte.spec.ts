import { cleanup, render, screen, waitFor } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  notificationSettings,
  observeCurrentDevice,
  type Connection,
  type CurrentDeviceRef,
} from "../../../lib/storage/index.ts";
import {
  freshFactory,
  hex,
  must,
  tab,
  withPatchedStore,
} from "../../../lib/storage/test-support.ts";
import {
  approvalFixtureOrigin,
  seedCurrentAccount,
} from "../../../lib/storage/test-job-support.ts";

const turnOnPush = vi.hoisted(() => vi.fn<() => Promise<void>>(() => Promise.resolve()));
const app = vi.hoisted(() => ({
  phase: "ready",
  push: "granted" as string | undefined,
  turnOnPush,
  account: undefined as { rt: { db: Connection }; current: CurrentDeviceRef } | undefined,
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
const { JOB_NOTICES, NOTICE_ASK, NOTICE_JOB, NOTICE_SHARED_JOB, NOTICE_WORKING } =
  await import("../../../lib/worker/notice.ts");

beforeEach(() => {
  app.phase = "ready";
  app.push = "granted";
  app.account = undefined;
  runtime.protocol = 1;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const examples = () => [...document.querySelectorAll(".lockview .noti")];
const flat = (text: string | null | undefined) => (text ?? "").replaceAll(/\s+/gu, " ");
const detailsSwitch = () => screen.findByRole("switch", { name: /通知に詳細を出す/u });
const automaticSwitch = () => screen.findByRole("switch", { name: /自動処理を通知する/u });

async function openSettings(protocol: 1 | 2 = 2): Promise<Connection> {
  runtime.protocol = protocol;
  const factory = freshFactory();
  const db = tab(factory);
  await seedCurrentAccount(db, hex(1), hex(2));
  const current = must(await observeCurrentDevice(db, approvalFixtureOrigin, { account: hex(2) }));
  app.account = { rt: { db }, current };
  render(Notifications);
  return tab(factory);
}

test("version 1 (the default build): general wording only, no settings, and the pre-processing notice", async () => {
  await openSettings(1);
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

test("version 2: defaults, previews and the general notifications around delivery", async () => {
  await openSettings();
  const details = await detailsSwitch();
  const automatic = await automaticSwitch();
  expect(details).toHaveProperty("checked", true);
  expect(automatic).toHaveProperty("checked", false);
  expect(details).toHaveProperty("disabled", false);
  expect(automatic).toHaveProperty("disabled", false);
  const delivery = flat(screen.getByText(/処理の結果がすぐに分からない/u).textContent);
  expect(delivery).toContain(`「${NOTICE_WORKING}」か「${NOTICE_SHARED_JOB}」`);
  expect(delivery).toContain(`「${JOB_NOTICES.approval}」`);
  expect(delivery).toContain(`「${JOB_NOTICES.postponed}」`);
  expect(delivery).toContain(`「${JOB_NOTICES.automatic}」のように結果だけを知らせる`);
  const shown = examples().map((example) => flat(example.textContent));
  expect(shown).toHaveLength(2);
  expect(shown[0]).toContain("未検証のアプリ");
  expect(shown[0]).toContain("署名の承認が必要です");
  expect(shown[0]).toContain("Example Notes");
  expect(shown[1]).toContain(NOTICE_ASK);
  expect(screen.queryByText("この版では、通知の内容は変えられません")).toBeNull();
});

test("version 2 saves each switch through storage and reopens with the saved settings", async () => {
  const reader = await openSettings();
  const signal = new AbortController().signal;
  const user = userEvent.setup();
  await user.click(await detailsSwitch());
  await waitFor(async () => {
    expect(await detailsSwitch()).toHaveProperty("checked", false);
    expect(await notificationSettings(reader, signal)).toEqual({
      details: false,
      automatic: false,
    });
  });
  await user.click(await automaticSwitch());
  await waitFor(async () => {
    expect(await automaticSwitch()).toHaveProperty("checked", true);
    expect(await notificationSettings(reader, signal)).toEqual({ details: false, automatic: true });
  });
  cleanup();
  render(Notifications);
  expect(await detailsSwitch()).toHaveProperty("checked", false);
  expect(await automaticSwitch()).toHaveProperty("checked", true);
  await user.click(await automaticSwitch());
  await waitFor(async () => {
    expect(await automaticSwitch()).toHaveProperty("checked", false);
    expect(await notificationSettings(reader, signal)).toEqual({
      details: false,
      automatic: false,
    });
  });
  await user.click(await detailsSwitch());
  await waitFor(async () => {
    expect(await detailsSwitch()).toHaveProperty("checked", true);
    expect(await notificationSettings(reader, signal)).toEqual({ details: true, automatic: false });
  });
});

test("a failed write keeps the last committed switch value and can be retried", async () => {
  await openSettings();
  const user = userEvent.setup();
  const automatic = await automaticSwitch();
  await withPatchedStore(
    "put",
    () => {
      throw new DOMException("write failed", "QuotaExceededError");
    },
    async () => {
      await user.click(automatic);
      expect((await screen.findByRole("alert")).textContent).toContain(
        "通知の設定を保存できませんでした",
      );
      expect(automatic).toHaveProperty("checked", false);
    },
  );
  await user.click(automatic);
  await waitFor(() => {
    expect(automatic).toHaveProperty("checked", true);
  });
  expect(screen.queryByRole("alert")).toBeNull();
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

test("links back to settings, and opens the diagnostics as a sheet (docs/ui-sheets.md 3.5)", () => {
  render(Notifications);
  expect(screen.getByRole("link", { name: /設定/u }).getAttribute("href")).toBe("/settings");
  // 通知の設定からは、シート（`?sheet=diagnostics`）で開く。開閉は Playwright（e2e/sheet-diagnostics.spec.ts）で見る。
  expect(screen.getByRole("button", { name: /^通知の診断/u })).toBeTruthy();
  expect(screen.queryByRole("link", { name: /通知の診断/u })).toBeNull();
});

test("a device that is not ready reaches the diagnostics as the page", () => {
  app.phase = "none";
  render(Notifications);
  expect(screen.getByRole("link", { name: "通知の診断" }).getAttribute("href")).toBe(
    "/diagnostics",
  );
  expect(screen.queryByRole("button", { name: /^通知の診断/u })).toBeNull();
});

test("is closed to a device that has not registered", () => {
  app.phase = "none";
  render(Notifications);
  expect(screen.getByText("登録済みの端末でだけ使えます。")).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
});

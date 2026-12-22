import { cleanup, render, screen, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

const turnOnPush = vi.hoisted(() => vi.fn<() => Promise<void>>(() => Promise.resolve()));
interface DeviceList {
  account_id: string;
  devices: { device_key: string; kind: string; state: string; name: string }[];
}
const fixtures = vi.hoisted(() => ({
  app: {
    phase: "ready",
    push: "granted",
    persistent: true,
    account: { accountId: "ab".repeat(32), key: { publicKey: "self" }, api: { protocol: 2 } },
    list: undefined as DeviceList | undefined,
    info: { registration: "open" },
    turnOnPush,
  },
}));
vi.mock("../lib/ui/app.svelte.ts", () => ({ app: fixtures.app }));
// The connect sheet is closed here, so its saved results are never read.
vi.mock("../lib/ui/signer.ts", () => ({ pageSigner: () => ({ sharedOutbound: {} }) }));
vi.mock("$app/paths", () => ({
  resolve: (path: string) => path,
  asset: (path: string) => `/${path}`,
}));
vi.mock("../lib/account/recovery-runtime.ts", () => ({ kitOrigin: "https://kit.example" }));

const { default: Home } = await import("./+page.svelte");
const { default: Settings } = await import("./settings/+page.svelte");

const device = (key: string, kind: string, state: string, name = key) => ({
  device_key: key,
  kind,
  state,
  name,
});

beforeEach(() => {
  fixtures.app.phase = "ready";
  fixtures.app.push = "granted";
  fixtures.app.persistent = true;
  fixtures.app.list = {
    account_id: "ab".repeat(32),
    devices: [
      device("self", "browser", "active", "仕事用の iPhone"),
      device("kit", "recovery_kit", "active"),
    ],
  };
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test("home (card layout): state hero, counts, notification and connect cards", () => {
  render(Home);
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("ホーム");
  // 通知の許可だけで「署名できる」とは言わない（t144 G2）。届く状態と、届かないときの診断を案内する。
  expect(screen.getByText("通知が届く状態です")).toBeTruthy();
  expect(screen.queryByText("署名できます")).toBeNull();
  expect(
    screen.getByText(/この端末（仕事用の iPhone）に、署名の確認の通知が届きます/u),
  ).toBeTruthy();
  const counts = screen.getByRole("list", { name: "端末の数" });
  expect(
    within(counts)
      .getAllByRole("listitem")
      .map((item) => item.textContent?.replaceAll(/\s+/gu, "")),
  ).toEqual(["1現役のブラウザ", "1復旧キット"]);
  expect(screen.queryByText("復旧キットがまだありません")).toBeNull();
  expect(screen.getByRole("heading", { name: "通知" })).toBeTruthy();
  // 接続はシート（`/?sheet=connect`。docs/ui-sheets.md 1 章）。古い `/connect` へのリンクは出さない。
  expect(screen.getByRole("button", { name: "アプリをつなぐ" })).toBeTruthy();
  expect(screen.queryByRole("link", { name: "アプリをつなぐ" })).toBeNull();
  expect(screen.getByRole("link", { name: "つないだアプリを見る" }).getAttribute("href")).toBe(
    "/clients",
  );
});

test("home warns plainly when there is no recovery kit or notifications are off", async () => {
  fixtures.app.push = "default";
  fixtures.app.list = {
    account_id: "ab".repeat(32),
    devices: [device("self", "browser", "active")],
  };
  render(Home);
  expect(screen.getByText("通知がオフです")).toBeTruthy();
  expect(screen.getByText("復旧キットがまだありません")).toBeTruthy();
  await userEvent.setup().click(screen.getByRole("button", { name: "通知を有効にする" }));
  expect(turnOnPush).toHaveBeenCalledTimes(1);
});

test("the pre-registration home keeps the three ways in", () => {
  fixtures.app.phase = "none";
  render(Home);
  expect(screen.getByRole("link", { name: "アカウントを登録する" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "この端末を追加してもらう" })).toBeTruthy();
});

test("settings leads to the notification page, diagnostics, devices, the kit page and the nsec explanation", () => {
  render(Settings);
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("設定");
  expect(screen.getByText("いまの状態: オン")).toBeTruthy();
  expect(screen.getByText("許可済み")).toBeTruthy();
  const hrefs = screen.getAllByRole("link").map((link) => link.getAttribute("href"));
  expect(hrefs).toEqual([
    "/settings/notifications",
    "/diagnostics",
    "/devices",
    "https://kit.example",
    "/settings/transfer",
  ]);
  expect(screen.getByText("nsec の移管について")).toBeTruthy();
});

test("settings says when notifications are off or refused, and flags a missing kit", () => {
  fixtures.app.push = "denied";
  fixtures.app.list = {
    account_id: "ab".repeat(32),
    devices: [device("self", "browser", "active")],
  };
  render(Settings);
  expect(screen.getByText("いまの状態: ブラウザで拒否されています")).toBeTruthy();
  expect(screen.getByText("キットなし")).toBeTruthy();
});

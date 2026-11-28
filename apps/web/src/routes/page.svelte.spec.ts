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
vi.mock("$app/paths", () => ({
  resolve: (path: string) => path,
  asset: (path: string) => `/${path}`,
}));
vi.mock("../lib/account/recovery-runtime.ts", () => ({ kitOrigin: "https://kit.example" }));

const { default: Home } = await import("./+page.svelte");
const { default: Settings } = await import("./settings/+page.svelte");
const { default: History } = await import("./history/+page.svelte");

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
  expect(screen.getByText("署名できます")).toBeTruthy();
  expect(screen.getByText(/この端末（仕事用の iPhone）で/u)).toBeTruthy();
  const counts = screen.getByRole("list", { name: "端末の数" });
  expect(
    within(counts)
      .getAllByRole("listitem")
      .map((item) => item.textContent?.replaceAll(/\s+/gu, "")),
  ).toEqual(["1現役のブラウザ", "1復旧キット"]);
  expect(screen.queryByText("復旧キットがまだありません")).toBeNull();
  expect(screen.getByRole("heading", { name: "通知" })).toBeTruthy();
  expect(screen.getByRole("link", { name: "アプリをつなぐ" }).getAttribute("href")).toBe(
    "/connect",
  );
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

test("settings links to the notification diagnostics, devices and the kit page", () => {
  render(Settings);
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("設定");
  expect(screen.getByText("いまの状態: オン")).toBeTruthy();
  const hrefs = screen.getAllByRole("link").map((link) => link.getAttribute("href"));
  expect(hrefs).toEqual(["/diagnostics", "/devices", "https://kit.example"]);
});

test("history says honestly that it is not ready yet", () => {
  render(History);
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("履歴");
  expect(screen.getByText("まだ表示できません")).toBeTruthy();
});

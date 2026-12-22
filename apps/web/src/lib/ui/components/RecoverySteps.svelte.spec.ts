/* oxlint-disable typescript/no-unsafe-type-assertion -- the steps read only part of the account and the answer */
// 復旧の続き（docs/architecture.md 4.7）の問いと文。失効の送信から新しいキットまでは e2e-i6/safari-tab.spec.mjs で見る。
import type { DeviceInfo, DeviceList } from "@rime/api-types";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type * as storage from "../../storage/index.ts";
import type { RecoveryFollowup } from "../../storage/index.ts";
import { installDialogShim } from "./dialog-test-support.ts";

const now = 2_000_000;
const self = "22".repeat(32);
const mocks = vi.hoisted(() => ({
  answered: false,
  answer: vi.fn<() => Promise<boolean>>(),
  reason: null as "install" | null,
}));

const app = $state({
  phase: "ready",
  failure: "",
  push: "default",
  account: {
    accountId: "aa".repeat(32),
    api: { now: () => now },
    key: { publicKey: self },
    rt: { db: {}, origin: "https://rime.example" },
  },
  list: undefined as DeviceList | undefined,
  init: () => Promise.resolve(),
  refresh: vi.fn<() => Promise<DeviceList | undefined>>(),
  refreshDevices: () => Promise.resolve(),
});

vi.mock("../app.svelte.ts", () => ({ app }));
vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));
vi.mock("$app/navigation", () => ({
  afterNavigate: () => {},
  beforeNavigate: () => {},
  goto: () => Promise.resolve(),
  pushState: () => {},
  replaceState: () => {},
}));
vi.mock("$app/state", () => ({
  page: { state: {}, url: new URL("https://rime.example/recover"), route: { id: "/recover" } },
}));
vi.mock("../../account/recovery-runtime.ts", () => ({ kitOrigin: "https://kit.example" }));
vi.mock("../../platform/requirements.ts", async (original) => ({
  ...(await original<object>()),
  unsupportedReason: () => mocks.reason,
}));
vi.mock("../../storage/index.ts", async (original) => ({
  ...(await original<typeof storage>()),
  recoveryFollowup: () =>
    Promise.resolve({ answered: mocks.answered } as unknown as RecoveryFollowup),
  answerRecovery: mocks.answer,
}));

const { default: RecoverySteps } = await import("./RecoverySteps.svelte");

function device(byte: string, name: string, over: Partial<DeviceInfo> = {}): DeviceInfo {
  return {
    device_key: byte.repeat(32),
    name,
    kind: "browser",
    state: "active",
    created_at: 1_000_000,
    pairs: [],
    ...over,
  };
}
const me = device("22", "復旧したブラウザ", { created_at: 1_900_000 });
const phone = device("33", "Phone");
const laptop = device("44", "Laptop");
const kit = device("55", "Kit", { kind: "recovery_kit", kit_generation: 2 });

function listOf(...devices: DeviceInfo[]): DeviceList {
  return { account_id: "aa".repeat(32), devices } as unknown as DeviceList;
}

const nothingLost = () => screen.findByRole("button", { name: /失くした端末はない/u });
let restore: () => void;

beforeEach(() => {
  restore = installDialogShim();
  mocks.answered = false;
  mocks.reason = null;
  mocks.answer.mockReset().mockResolvedValue(true);
  app.phase = "ready";
  app.push = "default";
  app.refresh.mockReset().mockImplementation(() => Promise.resolve(app.list));
});
afterEach(() => {
  cleanup();
  restore();
});

test("asks about every other live device, chooses none, and keeps the next steps closed", async () => {
  app.list = listOf(me, phone, laptop, device("66", "Old", { state: "revoked" }));
  render(RecoverySteps);
  expect(await screen.findByRole("heading", { name: "失くした端末はどれですか？" })).toBeTruthy();
  const cards = within(screen.getAllByRole("list").at(-1) as HTMLElement).getAllByRole("listitem");
  expect(cards.map((card) => card.querySelector("b")?.textContent)).toEqual(["Phone", "Laptop"]);
  expect(screen.getByText(/このブラウザを失効させることもできます。/u)).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("link", { name: "キットのページを開く" })).toBeNull();
  expect(mocks.answer).not.toHaveBeenCalled();
});

test("a kit in the list is never said to stop at once", async () => {
  app.list = listOf(me, kit);
  render(RecoverySteps);
  const card = (await screen.findByText("Kit")).closest("li") as HTMLElement;
  expect(card.textContent).toMatch(/すぐには失効しません。.*72\s+時間は使え/u);
  expect(card.textContent).toContain("キットを持っている人が失効を取り消せます。");
});

test("「nothing lost」 is saved only for the devices that were shown", async () => {
  app.list = listOf(me, phone);
  app.refresh.mockImplementation(() => {
    app.list = listOf(me, phone, laptop);
    return Promise.resolve(app.list);
  });
  render(RecoverySteps);
  await fireEvent.click(await nothingLost());
  expect(await screen.findByText(/端末の一覧が変わりました。/u)).toBeTruthy();
  expect(mocks.answer).not.toHaveBeenCalled();
  await fireEvent.click(await nothingLost());
  expect(await screen.findByRole("link", { name: "キットのページを開く" })).toBeTruthy();
  expect(mocks.answer).toHaveBeenCalledOnce();
});

test("a list that cannot be read again saves no answer and says so", async () => {
  app.list = listOf(me, phone);
  app.refresh.mockImplementation(() => Promise.resolve(void 0));
  render(RecoverySteps);
  await fireEvent.click(await nothingLost());
  expect((await screen.findByRole("alert")).textContent).toContain("確かめられていません。");
  expect((await nothingLost()).hasAttribute("disabled")).toBe(true);
  expect(mocks.answer).not.toHaveBeenCalled();
});

test("after a revocation: since when, and what stays", async () => {
  app.list = listOf(me, laptop, { ...phone, state: "revoked", revocation_at: 1_950_000 });
  render(RecoverySteps);
  const done = await screen.findByRole("region", { name: "失効させた端末" });
  expect(done.textContent).toContain(
    `「Phone」は失効しました。${new Date(1_950_000_000).toLocaleString("ja-JP")} から、この端末は署名も承認もできません。`,
  );
  expect(done.textContent).toContain("その端末が追加した端末は残ります。");
  expect(
    await screen.findByRole("heading", { name: "ほかにも失くした端末はありますか？" }),
  ).toBeTruthy();
});

test("with no other live device there is nothing to ask", async () => {
  app.list = listOf(me);
  render(RecoverySteps);
  expect(await screen.findByRole("link", { name: "キットのページを開く" })).toBeTruthy();
  expect(mocks.answer).toHaveBeenCalledOnce();
});

test.each([
  { reason: null, push: "default", href: "/settings/notifications" },
  { reason: null, push: "granted", href: "/clients" },
  { reason: "install" as const, push: "default", href: "/devices?sheet=add" },
])("the last step for reason $reason, push $push goes to $href", async ({ reason, push, href }) => {
  mocks.answered = true;
  mocks.reason = reason;
  app.push = push;
  app.list = listOf(me, kit);
  render(RecoverySteps);
  await waitFor(() => {
    expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([href]);
  });
});

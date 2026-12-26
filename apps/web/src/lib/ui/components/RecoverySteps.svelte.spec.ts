/* oxlint-disable eslint/max-lines, typescript/no-unsafe-type-assertion -- the steps read only part of the account and the answer */
// 復旧の続き（docs/architecture.md 4.7）の問いと文。失効の送信から新しいキットまでは e2e-i6/safari-tab.spec.mjs で見る。
import type { DeviceInfo, DeviceList } from "@rime/api-types";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { locks } from "node:worker_threads";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type * as storage from "../../storage/index.ts";
import type { RecoveryFollowup } from "../../storage/index.ts";
import { installDialogShim } from "./dialog-test-support.ts";

const now = 2_000_000;
const self = "22".repeat(32);
const mocks = vi.hoisted(() => ({
  answered: false,
  answer: vi.fn<() => Promise<boolean>>(),
  read: vi.fn<() => Promise<void>>(),
  reason: null as "install" | null,
  revoke: vi.fn<(api: unknown, key: string) => Promise<{ state: string; effective_at: number }>>(),
}));

const api = {
  now: () => now,
  withSignal: () => api,
  withRequestTimeout: () => api,
  interruptOnAbort: () => api,
};

const app = $state({
  phase: "ready",
  failure: "",
  push: "default",
  account: {
    accountId: "aa".repeat(32),
    api,
    key: { publicKey: self },
    rt: { db: {}, origin: "https://rime.example" },
  },
  list: undefined as DeviceList | undefined,
  init: () => Promise.resolve(),
  refresh: vi.fn<() => Promise<DeviceList | undefined>>(),
  refreshDevices: vi.fn<() => Promise<void>>(),
  /** The members of the current epoch, once the permission log has been read and published. */
  refreshMembership: vi.fn<() => Promise<ReadonlySet<string> | undefined>>(),
});

vi.mock("../app.svelte.ts", () => ({ app }));
vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));
vi.mock("$app/navigation", () => ({
  afterNavigate: () => {},
  beforeNavigate: () => {},
  goto: (url: string, { replace }: { replace: boolean }) => {
    history[replace ? "replaceState" : "pushState"](null, "", url);
    return Promise.resolve();
  },
  pushState: () => {},
  replaceState: () => {},
}));
vi.mock("$app/state", () => ({
  page: { state: {}, url: new URL("https://rime.example/recover"), route: { id: "/recover" } },
}));
vi.mock("../../account/index.ts", () => ({ revokeDevice: mocks.revoke }));
vi.mock("../../account/recovery-runtime.ts", () => ({ kitOrigin: "https://kit.example" }));
vi.mock("../../platform/requirements.ts", async (original) => ({
  ...(await original<object>()),
  unsupportedReason: () => mocks.reason,
}));
vi.mock("../../storage/index.ts", async (original) => ({
  ...(await original<typeof storage>()),
  recoveryFollowup: async () => {
    await mocks.read();
    return { answered: mocks.answered } as unknown as RecoveryFollowup;
  },
  answerRecovery: mocks.answer,
}));

const { SUBMIT_WATCHDOG_MS } = await import("../storage-stall.ts");
const { LIST_READ_MS } = await import("../recovery-steps.ts");
const { default: RecoveryReminder } = await import("./RecoveryReminder.svelte");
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
/** The server keeps the first time of a revocation that had already begun. */
const EFFECTIVE = now + 5 * 3600;
const at = (seconds: number): string => new Date(seconds * 1000).toLocaleString("ja-JP");
const me = device("22", "復旧したブラウザ", { created_at: 1_900_000 });
const phone = device("33", "Phone");
const laptop = device("44", "Laptop");
const kit = device("55", "Kit", { kind: "recovery_kit", kit_generation: 2 });

function listOf(...devices: DeviceInfo[]): DeviceList {
  return { account_id: "aa".repeat(32), devices } as unknown as DeviceList;
}

/** Presses through the card, its sheet and the confirmation. The refresh sets the list, then goes on until `read`. */
async function revoke(
  target: DeviceInfo,
  after: DeviceList,
  read = new Promise<void>((resolve) => {
    setTimeout(resolve, 50);
  }),
): Promise<string> {
  mocks.revoke.mockResolvedValue({
    state: target.kind === "browser" ? "revoked" : "revocation_pending",
    effective_at: EFFECTIVE,
  });
  app.refreshDevices.mockImplementation(() => {
    app.list = after;
    return read;
  });
  const card = (await screen.findByText(target.name, { selector: "b" })).closest("li");
  await fireEvent.click(within(card as HTMLElement).getByRole("button"));
  const sheet = await screen.findByRole("dialog", { name: target.name });
  const press = within(sheet).getByRole("button", { name: "失効する" });
  // An earlier send to the same device is first checked against the list.
  await waitFor(() => {
    expect(press.hasAttribute("disabled")).toBe(false);
  });
  await fireEvent.click(press);
  const confirm = await screen.findByRole("alertdialog", { name: "失効しますか？" });
  const text = confirm.querySelector("p")?.textContent ?? "";
  await fireEvent.click(within(confirm).getByRole("button", { name: "失効する" }));
  await waitFor(() => {
    expect(mocks.revoke).toHaveBeenCalledWith(api, target.device_key);
  });
  return text;
}

const NOTHING_LOST = /失くした端末はない|ほかにはない/u;
const nothingLost = () => screen.findByRole("button", { name: NOTHING_LOST });
let restore: () => void;

beforeEach(() => {
  restore = installDialogShim();
  history.replaceState(null, "", "/recover");
  localStorage.clear();
  Object.defineProperty(navigator, "locks", { configurable: true, value: locks });
  mocks.answered = false;
  mocks.reason = null;
  mocks.answer.mockReset().mockResolvedValue(true);
  mocks.read.mockReset().mockResolvedValue();
  app.phase = "ready";
  app.push = "default";
  app.refresh.mockReset().mockImplementation(() => Promise.resolve(app.list));
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  restore();
  document.body.removeAttribute("style");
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
  render(RecoverySteps);
  const button = await nothingLost();
  app.refresh.mockImplementation(() => {
    app.list = listOf(me, phone, laptop);
    return Promise.resolve(app.list);
  });
  await fireEvent.click(button);
  expect(await screen.findByText(/端末の一覧が変わりました。/u)).toBeTruthy();
  expect(mocks.answer).not.toHaveBeenCalled();
  await fireEvent.click(await nothingLost());
  expect(await screen.findByRole("link", { name: "キットのページを開く" })).toBeTruthy();
  expect(mocks.answer).toHaveBeenCalledOnce();
});

test("a list that cannot be read again saves no answer and says so", async () => {
  app.list = listOf(me, phone);
  render(RecoverySteps);
  const button = await nothingLost();
  app.refresh.mockImplementation(() => Promise.resolve(void 0));
  await fireEvent.click(button);
  expect((await screen.findByRole("alert")).textContent).toContain("確かめられていません。");
  expect(screen.queryByRole("button", { name: NOTHING_LOST })).toBeNull();
  expect(mocks.answer).not.toHaveBeenCalled();
});

/** Presses 「nothing lost」 while the server takes `ms` to answer with the list. */
async function pressOnSlowList(ms: number, late = listOf(me, phone)): Promise<void> {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  app.list = listOf(me, phone);
  render(RecoverySteps);
  const button = await nothingLost();
  app.refresh.mockImplementation(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
    app.list = late;
    return late;
  });
  await fireEvent.click(button);
}

test("「nothing lost」 waits for a list that takes 8 s, says so, and is saved", async () => {
  await pressOnSlowList(8_000);
  await vi.advanceTimersByTimeAsync(7_000);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByText("端末の一覧を読み直しています…")).toBeTruthy();
  expect(mocks.answer).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(await screen.findByRole("link", { name: "キットのページを開く" })).toBeTruthy();
  expect(mocks.answer).toHaveBeenCalledOnce();
});

test("a device chosen as lost while the list is read takes 「nothing lost」 back", async () => {
  await pressOnSlowList(8_000);
  const card = screen.getByText("Phone", { selector: "b" }).closest("li") as HTMLElement;
  const lost = within(card).getByRole("button", { name: "この端末を失くした" });
  expect(lost.hasAttribute("disabled")).toBe(false);
  await fireEvent.click(lost);
  expect(await screen.findByRole("dialog", { name: "Phone" })).toBeTruthy();
  await vi.advanceTimersByTimeAsync(8_000);
  expect(mocks.answer).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog", { name: "Phone" })).toBeTruthy();
});

test.each([
  { wait: "a list with a new device", list: 8_000, late: listOf(me, phone, laptop), saved: 0 },
  { wait: "the saved answer", list: 0, late: listOf(me, phone), saved: 8_000 },
])(
  "leaving while 「nothing lost」 waits for $wait saves nothing, and the reminder stays",
  async ({ list, late, saved }) => {
    mocks.answer.mockImplementation(() => {
      mocks.answered = true;
      return Promise.resolve(true);
    });
    mocks.read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          setTimeout(resolve, saved);
        }),
    );
    await pressOnSlowList(list, late);
    await vi.advanceTimersByTimeAsync(1_000);
    cleanup();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(mocks.answer).not.toHaveBeenCalled();
    render(RecoveryReminder);
    expect(await screen.findByText("失くした端末がないか、まだ確かめていません")).toBeTruthy();
  },
);

test("a list that never arrives after 「nothing lost」 ends the wait and saves nothing", async () => {
  await pressOnSlowList(3_600_000);
  await vi.advanceTimersByTimeAsync(LIST_READ_MS);
  expect((await screen.findByRole("alert")).textContent).toContain("確かめられていません。");
  expect(screen.getByRole("button", { name: "もう一度読む" }).hasAttribute("disabled")).toBe(false);
  expect(mocks.answer).not.toHaveBeenCalled();
});

test.each([
  { name: "nobody else", devices: [me] },
  { name: "a lost phone", devices: [me, phone] },
])(
  "a list from an earlier page is not an answer when it cannot be read again: $name",
  async ({ devices }) => {
    const read = Promise.withResolvers<DeviceList | undefined>();
    app.refresh.mockImplementation(() => read.promise);
    app.list = listOf(...devices);
    render(RecoverySteps);
    expect(await screen.findByText("端末の一覧を読み直しています…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: NOTHING_LOST })).toBeNull();
    read.resolve(void 0);
    expect((await screen.findByRole("alert")).textContent).toContain("確かめられていません。");
    expect(screen.queryByRole("button", { name: NOTHING_LOST })).toBeNull();
    expect(mocks.answer).not.toHaveBeenCalled();
    app.refresh.mockImplementation(() => {
      app.list = listOf(me, phone);
      return Promise.resolve(app.list);
    });
    await fireEvent.click(screen.getByRole("button", { name: "もう一度読む" }));
    expect(await nothingLost()).toBeTruthy();
  },
);

test("a saved answer that is never read hides neither the list nor the revocation", async () => {
  mocks.read.mockReturnValue(new Promise<void>(() => {}));
  app.list = listOf(me, phone, laptop);
  render(RecoverySteps);
  await revoke(phone, listOf(me, { ...phone, state: "revoked", revocation_at: 1_950_000 }, laptop));
  expect(await screen.findByText("失効しました。")).toBeTruthy();
  expect(screen.getByText("Laptop", { selector: "b" })).toBeTruthy();
});

test.each(["read", "answer"] as const)(
  "a saved answer whose %s never settles frees the buttons and lets the user go on",
  async (stalled) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mocks[stalled].mockReturnValue(new Promise<never>(() => {}));
    app.list = listOf(me, phone);
    render(RecoverySteps);
    await fireEvent.click(await nothingLost());
    await vi.advanceTimersByTimeAsync(SUBMIT_WATCHDOG_MS);
    expect((await screen.findByRole("alert")).textContent).toContain(
      "答えを保存できたかは確認できていません。",
    );
    expect(screen.getByRole("link", { name: "キットのページを開く" })).toBeTruthy();
  },
);

test("a list that is never read again after a revocation leaves the next device revocable", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  app.list = listOf(me, phone, laptop);
  render(RecoverySteps);
  await revoke(phone, app.list, new Promise<void>(() => {}));
  await vi.advanceTimersByTimeAsync(SUBMIT_WATCHDOG_MS);
  const next = screen.getByText("Laptop", { selector: "b" }).closest("li") as HTMLElement;
  expect(within(next).getByRole("button", { hidden: true }).hasAttribute("disabled")).toBe(false);
});

test("revoking the only other device opens the new kit step by itself, and keeps the result", async () => {
  app.list = listOf(me, phone);
  render(RecoverySteps);
  const text = await revoke(
    phone,
    listOf(me, { ...phone, state: "revoked", revocation_at: 1_950_000 }),
  );
  expect(text).toBe(
    `「Phone」（ブラウザ・追加 ${at(1_000_000)}・鍵 33333333…）を失効します。すぐ署名できなくなります。よろしいですか？`,
  );
  expect(
    await screen.findByRole("heading", { name: "新しい復旧キットを作ってください" }),
  ).toBeTruthy();
  expect(mocks.answer).toHaveBeenCalledOnce();
  expect(within(screen.getByRole("dialog")).getByText("失効しました。")).toBeTruthy();
});

test("an answer that cannot be saved is tried once per list and can be pressed", async () => {
  mocks.answer.mockResolvedValue(false);
  app.list = listOf(me);
  render(RecoverySteps);
  expect(await screen.findByText(/答えを保存できませんでした。/u)).toBeTruthy();
  expect(mocks.answer).toHaveBeenCalledOnce();
  mocks.answer.mockResolvedValue(true);
  await fireEvent.click(await nothingLost());
  expect(await screen.findByRole("link", { name: "キットのページを開く" })).toBeTruthy();
});

test("a kit the user has just revoked: no 「nothing lost」, and no advice to cancel it", async () => {
  app.list = listOf(me, kit);
  render(RecoverySteps);
  const until = now + 72 * 3600;
  const text = await revoke(
    kit,
    listOf(me, { ...kit, state: "revocation_pending", revocation_at: until }),
  );
  expect(text).toBe(
    `「Kit」（復旧キット・追加 ${at(1_000_000)}・鍵 55555555…）を失効します。72 時間の猶予のあとに効きます。よろしいですか？`,
  );
  expect(await screen.findByRole("button", { name: "ほかにはない" })).toBeTruthy();
  expect(screen.getByRole("heading", { name: "ほかにも失くした端末はありますか？" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: /すべて手元にある/u })).toBeNull();
  expect(screen.getAllByText(/キットの失効が 3 日後 に効きます。/u)).toHaveLength(2);
  expect(screen.queryByText(/心当たりがなければ/u)).toBeNull();
  const sheet = within(screen.getByRole("dialog"));
  expect(
    sheet.getByText(
      `キットを失効する手続きを始めました。${at(EFFECTIVE)} に効きます。それまでは取り消せます。`,
    ),
  ).toBeTruthy();
  expect(sheet.getByRole("button", { name: "失効を取り消す" })).toBeTruthy();
  expect(sheet.queryByRole("button", { name: "失効する" })).toBeNull();
});

test("a kit whose revocation began before this browser joined keeps the advice to cancel it", async () => {
  const pending = { state: "revocation_pending", revocation_at: now + 3600 } as const;
  app.list = listOf(me, { ...kit, ...pending });
  render(RecoverySteps);
  expect(await screen.findByText(/心当たりがなければ取り消してください/u)).toBeTruthy();
  expect(screen.queryByText(/72\s+時間/u)).toBeNull();
});

test("the address of this browser's own sheet opens nothing", async () => {
  history.replaceState(null, "", `/recover?sheet=device&d=${self.slice(0, 16)}`);
  app.list = listOf(me, phone);
  render(RecoverySteps);
  await screen.findByText("Phone");
  await waitFor(() => {
    expect(location.search).toBe("");
  });
  expect(screen.queryByRole("dialog")).toBeNull();
});

test("a revoked browser: since when, what stays, and no claim about who revoked it", async () => {
  app.list = listOf(me, laptop, { ...phone, state: "revoked", revocation_at: 1_950_000 });
  render(RecoverySteps);
  const gone = await screen.findByRole("region", { name: "失効した端末" });
  expect(gone.textContent).toContain(
    `「Phone」は ${at(1_950_000)} に失効しました。その端末は、それから署名も承認もできません。`,
  );
  expect(gone.textContent).toContain("その端末が追加した端末は残ります。");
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

const REVOKE_TAB = "このタブの端末を失効させてください";
const ADD_HOME = "ホーム画面の Rime を追加してください";
const KEEP_TAB = "このタブを開いたままにしてください";
const homeApp = device("66", "Home screen app", { created_at: 1_950_000 });

/** The last step in a Safari tab, once the home-screen app is a member of the account. */
function lastStep(): void {
  mocks.answered = true;
  mocks.reason = "install";
  app.list = listOf(me, kit, homeApp);
  render(RecoverySteps);
}

// t549: the tab is the only device that can hand the permissions over. Revoked before that, only the kit is left.
test("the tab asks for its revocation only after the log shows every other device", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  app.refreshMembership.mockReset().mockResolvedValue(new Set([self, kit.device_key]));
  lastStep();
  expect(await screen.findByRole("heading", { name: KEEP_TAB })).toBeTruthy();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(app.refreshMembership).toHaveBeenCalledOnce();
  expect(screen.queryByRole("heading", { name: REVOKE_TAB })).toBeNull();
  app.refreshMembership.mockResolvedValue(new Set([self, kit.device_key, homeApp.device_key]));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await screen.findByRole("heading", { name: REVOKE_TAB })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: KEEP_TAB })).toBeNull();
});

// t549: after a second recovery or with a computer, the other browsers are older than this tab. They may be lost or dead.
test("with only older browsers the step keeps the how-to and never asks for the revocation", async () => {
  mocks.answered = true;
  mocks.reason = "install";
  app.list = listOf(me, kit, phone);
  const all = new Set([self, kit.device_key, phone.device_key]);
  app.refreshMembership.mockReset().mockResolvedValue(all);
  render(RecoverySteps);
  expect(await screen.findByRole("heading", { name: ADD_HOME })).toBeTruthy();
  expect(screen.getByText(/Safari の共有ボタンから「ホーム画面に追加」を選び/u)).toBeTruthy();
  expect(screen.getByRole("link", { name: "端末を追加する" })).toBeTruthy();
  // The way on for an app that is already there starts in that app: opening it proves that it lives.
  expect(
    screen.getByText(/もう端末の一覧にあって署名もできるなら、追加は要りません/u),
  ).toBeTruthy();
  expect(screen.queryByRole("heading", { name: REVOKE_TAB })).toBeNull();
  expect(screen.queryByRole("heading", { name: KEEP_TAB })).toBeNull();
  cleanup();

  // An app that is added now brings the revocation back, and only that app is named.
  app.list = listOf(me, kit, phone, homeApp);
  app.refreshMembership.mockResolvedValue(new Set([...all, homeApp.device_key]));
  render(RecoverySteps);
  expect(await screen.findByRole("heading", { name: REVOKE_TAB })).toBeTruthy();
  expect(
    screen.getByText(/^「Home screen app」が読めるように、アプリの許可を渡しました。/u),
  ).toBeTruthy();
});

test("a revoked tab names the kit as the way when the home-screen app still waits", () => {
  mocks.reason = "install";
  app.phase = "revoked";
  render(RecoverySteps);
  expect(screen.getByRole("alert").textContent).toContain("このタブの端末は失効しました。");
  expect(screen.getByText(/アプリの許可が届くのを待っています.*復旧してください。/u)).toBeTruthy();
  expect(screen.getByRole("link", { name: "復旧キットのページを開く" })).toBeTruthy();
});

test("a log that cannot be read takes the tab's revocation back, or never offers it", async () => {
  app.refreshMembership.mockReset().mockRejectedValue(new Error("offline"));
  lastStep();
  expect(await screen.findByRole("heading", { name: KEEP_TAB })).toBeTruthy();
  await waitFor(() => {
    expect(app.refreshMembership).toHaveBeenCalled();
  });
  expect(screen.queryByRole("heading", { name: REVOKE_TAB })).toBeNull();
  cleanup();

  const all = new Set([self, kit.device_key, homeApp.device_key]);
  app.refreshMembership.mockReset().mockResolvedValue(all);
  lastStep();
  expect(await screen.findByRole("heading", { name: REVOKE_TAB })).toBeTruthy();
  app.refreshMembership.mockRejectedValue(new Error("offline"));
  app.list = listOf(me, kit, homeApp);
  expect(await screen.findByRole("heading", { name: KEEP_TAB })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: REVOKE_TAB })).toBeNull();
});

test("a kit that is not in the log keeps the tab too: it could not take over", async () => {
  app.refreshMembership.mockReset().mockResolvedValue(new Set([self, homeApp.device_key]));
  lastStep();
  await waitFor(() => {
    expect(app.refreshMembership).toHaveBeenCalled();
  });
  expect(await screen.findByRole("heading", { name: KEEP_TAB })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: REVOKE_TAB })).toBeNull();
});

// t549 (gate): a confirmation is about the devices that were read, not about the ones that came after.
const newer = device("77", "Newer", { created_at: 1_960_000 });
const goneApp = { ...homeApp, state: "revoked" as const, revocation_at: 1_970_000 };

/** The step asks for the revocation; then the list changes, and the next read stays open until the test ends it. */
async function changedAfterTheHandover(
  ...devices: DeviceInfo[]
): Promise<PromiseWithResolvers<ReadonlySet<string>>> {
  const read = Promise.withResolvers<ReadonlySet<string>>();
  const known = new Set([self, kit.device_key, homeApp.device_key]);
  app.refreshMembership.mockReset().mockResolvedValue(known);
  lastStep();
  expect(await screen.findByRole("heading", { name: REVOKE_TAB })).toBeTruthy();
  app.refreshMembership.mockReturnValueOnce(read.promise);
  app.list = listOf(me, kit, ...devices);
  await waitFor(() => {
    expect(app.refreshMembership).toHaveBeenCalledTimes(2);
  });
  return read;
}

function expectKept(): void {
  expect(screen.getByRole("heading", { name: KEEP_TAB })).toBeTruthy();
  expect(screen.queryByRole("heading", { name: REVOKE_TAB })).toBeNull();
  expect(screen.queryByText(/アプリの許可を渡しました/u)).toBeNull();
}

test.each([
  { change: "a replacement in one update", devices: [goneApp, newer], names: "「Newer」" },
  { change: "an addition", devices: [homeApp, newer], names: "「Home screen app」「Newer」" },
])("$change takes the revocation back until the new devices are read", async (row) => {
  const read = await changedAfterTheHandover(...row.devices);
  expectKept();
  read.resolve(new Set([self, kit.device_key, homeApp.device_key, newer.device_key]));
  expect(await screen.findByRole("heading", { name: REVOKE_TAB })).toBeTruthy();
  expect(screen.getByText(/アプリの許可を渡しました/u).textContent).toContain(
    `${row.names}が読めるように`,
  );
});

test.each([
  {
    end: "fails",
    finish: (read: PromiseWithResolvers<ReadonlySet<string>>) => {
      read.reject(new Error("offline"));
    },
  },
  {
    end: "does not show the new device",
    finish: (read: PromiseWithResolvers<ReadonlySet<string>>) => {
      read.resolve(new Set([self, kit.device_key]));
    },
  },
])("after a replacement, a read that $end keeps the tab until one succeeds", async ({ finish }) => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const read = await changedAfterTheHandover(goneApp, newer);
  app.refreshMembership.mockResolvedValue(new Set([self, kit.device_key, newer.device_key]));
  finish(read);
  await vi.advanceTimersByTimeAsync(1_000);
  expectKept();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await screen.findByRole("heading", { name: REVOKE_TAB })).toBeTruthy();
});

test("a browser from the same second as this tab is not taken for a newer one", async () => {
  mocks.answered = true;
  mocks.reason = "install";
  const same = { ...homeApp, created_at: me.created_at };
  app.list = listOf(me, kit, same);
  app.refreshMembership
    .mockReset()
    .mockResolvedValue(new Set([self, kit.device_key, same.device_key]));
  render(RecoverySteps);
  expect(await screen.findByRole("heading", { name: ADD_HOME })).toBeTruthy();
  // Not a dead end: the app that is already there can still revoke the tab.
  expect(
    screen.getByText(/もう端末の一覧にあって署名もできるなら、追加は要りません/u),
  ).toBeTruthy();
  expect(screen.queryByRole("heading", { name: REVOKE_TAB })).toBeNull();
});

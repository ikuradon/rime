// oxlint-disable eslint/max-lines -- one page: the invitation, its end, the retry and what follows the registration
import { cleanup, render, screen, waitFor } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { sleep } from "../../lib/ui/time.ts";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { RecipientReservation } from "../../lib/storage/index.ts";
import { NOT_STARTED_TEXT, NotStarted } from "../../lib/ui/not-started.ts";
import { QrChecking } from "../../lib/account/qr-cleanup.ts";

const mocks = vi.hoisted(() => ({
  startJoining: vi.fn<() => Promise<unknown>>(),
  pollJoining: vi.fn<() => Promise<unknown>>(),
  cancelJoining: vi.fn<() => Promise<string>>(),
  loadReservation: vi.fn<() => Promise<RecipientReservation | null>>(),
  resumed: false,
  adopt: vi.fn<() => Promise<void>>(),
  refreshMembership: vi.fn<() => Promise<void>>(() => Promise.resolve()),
  releaseLease: vi.fn<() => Promise<void>>(),
  listeners: [] as ((event: MessageEvent<unknown>) => void)[],
}));

class FakeBroadcast {
  addEventListener(_type: string, listener: (event: MessageEvent<unknown>) => void): void {
    mocks.listeners.push(listener);
  }
  close(): void {
    mocks.listeners.length = 0;
  }
}

vi.mock("$app/navigation", () => ({ beforeNavigate: vi.fn<() => void>() }));
vi.mock("$app/paths", () => ({
  resolve: (path: string) => path,
  asset: (path: string) => `/${path}`,
}));
const self = "11".repeat(32);
/** What the page learns after the registration. */
const joined = $state({
  account: undefined as
    | {
        key: { publicKey: string };
        accountId: string;
        identity: { user: { groupKey: string }; senderKey: string };
      }
    | undefined,
  members: undefined as ReadonlySet<string> | undefined,
  push: "granted",
});
vi.mock("../../lib/ui/app.svelte.ts", () => ({
  app: {
    get phase() {
      return mocks.resumed ? "joining" : "none";
    },
    get account() {
      return joined.account;
    },
    get publishedMembers() {
      return joined.members;
    },
    get push() {
      return joined.push;
    },
    refreshMembership: mocks.refreshMembership,
    rt: {},
    get boot() {
      return mocks.resumed
        ? { kind: "joining", key: { publicKey: "11".repeat(32) } }
        : { kind: "none" };
    },
    adopt: mocks.adopt,
  },
}));
vi.mock("../../lib/storage/index.ts", () => ({ loadRecipientReservation: mocks.loadReservation }));
vi.mock("../../lib/ui/device-flow.ts", () => ({
  startJoining: mocks.startJoining,
  pollJoining: mocks.pollJoining,
  cancelJoining: mocks.cancelJoining,
}));

const { default: Page } = await import("./+page.svelte");

beforeEach(() => {
  mocks.resumed = false;
  mocks.loadReservation.mockResolvedValue(null);
  vi.stubGlobal("BroadcastChannel", FakeBroadcast);
  mocks.startJoining.mockResolvedValue({
    attempt: {
      key: { publicKey: "11".repeat(32) },
      free: vi.fn<() => void>(),
      expireInvite: vi.fn<() => void>(),
      releaseLease: mocks.releaseLease,
    },
    invite: "rime-pair:xyz",
    inviteUntil: Date.now() + 600_000,
    reservation: { kind: "join", key: "11".repeat(32) },
  });
  mocks.pollJoining.mockResolvedValue(null);
  mocks.releaseLease.mockResolvedValue();
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  joined.account = undefined;
  joined.members = undefined;
  joined.push = "granted";
});

test("D: an enrollment notice runs the next poll at once instead of waiting for the timer", async () => {
  render(Page);
  await userEvent.setup().click(screen.getByRole("button", { name: "招待コードを作る" }));
  await waitFor(() => {
    expect(mocks.pollJoining).toHaveBeenCalledTimes(1);
  });
  // 次の定期の照会は 2 秒後。知らせはそれを待たない。
  for (const listener of mocks.listeners) {
    listener(new MessageEvent("message", { data: { type: "devices_changed" } }));
  }
  await sleep(100);
  expect(mocks.pollJoining).toHaveBeenCalledTimes(1);
  for (const listener of mocks.listeners) {
    listener(new MessageEvent("message", { data: { type: "enrollment" } }));
  }
  await waitFor(() => {
    expect(mocks.pollJoining).toHaveBeenCalledTimes(2);
  });
  cleanup();
  expect(mocks.listeners).toHaveLength(0);
});

const INVITE = "rime-pair:SECRETSECRETSECRET";

// t549: the permissions come later, from the device that added this one.
test("the page says that this device can sign only once its permissions are there", async () => {
  const adopted = Promise.withResolvers<void>();
  mocks.adopt.mockReturnValueOnce(adopted.promise);
  mocks.pollJoining.mockResolvedValue({ account: {}, persistent: true });
  const { container } = render(Page);
  await userEvent.setup().click(screen.getByRole("button", { name: "招待コードを作る" }));
  // The code is used up while the page still reads the list: neither the code nor its steps are shown.
  await screen.findByText("この端末の登録が済みました。使う準備をしています…");
  expect(container.querySelector("svg")).toBeNull();
  expect(screen.queryByText(/この QR を読み取る/u)).toBeNull();
  // The list may never come, so this state has a way on.
  expect(screen.getByRole("button", { name: "読み込み直す" })).toBeTruthy();

  joined.account = {
    key: { publicKey: self },
    accountId: "22".repeat(32),
    identity: { user: { groupKey: "33".repeat(32) }, senderKey: "44".repeat(32) },
  };
  joined.push = "default";
  adopted.resolve();
  await screen.findByText("追加されました。");
  expect(mocks.refreshMembership).toHaveBeenCalledOnce();
  expect(screen.queryByText(/署名の要求を受けられます/u)).toBeNull();
  expect(screen.getByText(/この端末の通知はまだオフです。/u)).toBeTruthy();

  joined.members = new Set([self]);
  await screen.findByText("追加されました。この端末でも署名の要求を受けられます。");
});

test("a wait that the browser ended at its start speaks of this start only: a half may be added already", async () => {
  mocks.startJoining.mockRejectedValueOnce(new NotStarted());
  render(Page);
  await userEvent.setup().click(screen.getByRole("button", { name: "招待コードを作る" }));
  expect((await screen.findByRole("alert")).textContent).toBe(NOT_STARTED_TEXT);
  expect(NOT_STARTED_TEXT).not.toContain("何も追加していません");
});

test("an unconfirmed retry reports ongoing checks and completes on a later notification", async () => {
  mocks.startJoining.mockResolvedValue({
    attempt: {
      free: vi.fn<() => void>(),
      expireInvite: vi.fn<() => void>(),
    },
    invite: "rime-pair:xyz",
    inviteUntil: Date.now() + 600_000,
    reservation: null,
    retryingSigner: true,
  });
  mocks.pollJoining
    .mockRejectedValueOnce(new QrChecking("saved"))
    .mockResolvedValueOnce({ account: {}, persistent: true });
  render(Page);
  await userEvent.setup().click(screen.getByRole("button", { name: "招待コードを作る" }));
  const notice = await screen.findByRole("alert");
  expect(notice.textContent).toBe("追加の状態を確認できていません。確認を続けています。");
  expect(mocks.pollJoining).toHaveBeenCalledTimes(1);
  for (const listener of mocks.listeners) {
    listener(new MessageEvent("message", { data: { type: "enrollment" } }));
  }
  await screen.findByText("追加されました。");
  expect(mocks.pollJoining).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
});

test("stopping hides the QR, releases the receiver and checks the registration while staying on the page", async () => {
  mocks.releaseLease.mockRejectedValueOnce(new Error("cleanup failed"));
  mocks.cancelJoining.mockResolvedValue("checking");
  render(Page);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "招待コードを作る" }));
  await user.click(await screen.findByRole("button", { name: "追加を中止" }));
  expect(mocks.releaseLease).toHaveBeenCalledOnce();
  expect(mocks.cancelJoining).toHaveBeenCalledOnce();
  expect(screen.queryByLabelText("招待コード")).toBeNull();
  expect((await screen.findByRole("alert")).textContent).toContain("終了を確認できませんでした");
});

test("a previously bound incomplete device with no reservation has no stop button", async () => {
  mocks.resumed = true;
  render(Page);
  await waitFor(() => {
    expect(mocks.loadReservation).toHaveBeenCalledOnce();
  });
  expect(screen.queryByRole("button", { name: "追加を中止" })).toBeNull();
  expect(screen.queryByRole("button", { name: "復旧を中止" })).toBeNull();
});

test.each([
  { kind: "join", name: "追加を中止" },
  { kind: "recover", name: "復旧を中止" },
] as const)("stops the saved $kind reservation and returns home", async ({ kind, name }) => {
  const key = "11".repeat(32);
  const assign = vi.fn<(path: string) => void>();
  vi.stubGlobal("location", { assign });
  mocks.resumed = true;
  mocks.loadReservation.mockResolvedValue({ kind, key });
  mocks.cancelJoining.mockResolvedValue("cancelled");
  render(Page);
  await userEvent.setup().click(await screen.findByRole("button", { name }));
  expect(mocks.cancelJoining).toHaveBeenCalledExactlyOnceWith(
    {},
    key,
    expect.any(AbortSignal),
    kind,
  );
  expect(mocks.releaseLease).not.toHaveBeenCalled();
  expect(assign).toHaveBeenCalledExactlyOnceWith("/");
});

test("the invite is shown as a QR plus the text, and the secret is only in the pixels and the text box", async () => {
  mocks.startJoining.mockResolvedValue({
    attempt: {
      key: { publicKey: "11".repeat(32) },
      free: vi.fn<() => void>(),
      expireInvite: vi.fn<() => void>(),
    },
    invite: INVITE,
    inviteUntil: Date.now() + 600_000,
  });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const href = location.href;
  const { container } = render(Page);
  await userEvent.setup().click(screen.getByRole("button", { name: "招待コードを作る" }));
  await waitFor(() => {
    expect(container.querySelector("svg[role='img']")).not.toBeNull();
  });
  expect(container.querySelectorAll("svg[role='img'] path")).toHaveLength(1);
  expect(screen.getByLabelText<HTMLTextAreaElement>("招待コード").value).toBe(INVITE);
  for (const el of document.body.querySelectorAll("*")) {
    for (const name of el.getAttributeNames()) {
      expect(el.getAttribute(name)).not.toContain("SECRETSECRET");
    }
  }
  expect(location.href).toBe(href);
  expect(log).not.toHaveBeenCalled();
  expect(warn).not.toHaveBeenCalled();
});

test("when the invite expires the QR and the text disappear and only the expired invite session is released", async () => {
  const free = vi.fn<() => void>();
  const expireInvite = vi.fn<() => void>();
  mocks.startJoining.mockResolvedValue({
    attempt: { key: { publicKey: "11".repeat(32) }, free, expireInvite },
    invite: INVITE,
    inviteUntil: Date.now() + 1200,
  });
  const { container } = render(Page);
  await userEvent.setup().click(screen.getByRole("button", { name: "招待コードを作る" }));
  await waitFor(() => {
    expect(container.querySelector("svg[role='img']")).not.toBeNull();
  });
  expect(expireInvite).not.toHaveBeenCalled();
  await waitFor(
    () => {
      expect(screen.getByText("コードの期限が切れました。もう一度作ってください。")).toBeTruthy();
    },
    { timeout: 4000 },
  );
  expect(container.querySelector("svg")).toBeNull();
  expect(screen.queryByLabelText("招待コード")).toBeNull();
  expect(screen.queryByRole("button", { name: "コピーする" })).toBeNull();
  expect(document.body.textContent).not.toContain("SECRETSECRET");
  // 期限切れの招待のセッションだけを捨てる。試行全体の free() は呼ばない（開封済みの登録を壊さない）。
  expect(expireInvite).toHaveBeenCalled();
  expect(free).not.toHaveBeenCalled();
});

test("after the registration succeeded the expiry still releases the invite session, and the page keeps no invite text", async () => {
  const expireInvite = vi.fn<() => void>();
  mocks.startJoining.mockResolvedValue({
    attempt: { key: { publicKey: "11".repeat(32) }, free: vi.fn<() => void>(), expireInvite },
    invite: INVITE,
    inviteUntil: Date.now() + 1200,
  });
  mocks.pollJoining.mockResolvedValue({ account: {}, persistent: true });
  render(Page);
  await userEvent.setup().click(screen.getByRole("button", { name: "招待コードを作る" }));
  await waitFor(() => {
    expect(screen.getByText("追加されました。")).toBeTruthy();
  });
  expect(expireInvite).not.toHaveBeenCalled();
  // 完了画面に留まったまま期限を過ぎる。
  await waitFor(
    () => {
      expect(expireInvite).toHaveBeenCalled();
    },
    { timeout: 4000 },
  );
  expect(document.body.textContent).not.toContain("SECRETSECRET");
  expect(screen.queryByLabelText("招待コード")).toBeNull();
});

test("an expired attempt stays expired when the device clock moves back, and can be remade", async () => {
  const start = Date.now();
  mocks.startJoining.mockResolvedValue({
    attempt: {
      key: { publicKey: "11".repeat(32) },
      free: vi.fn<() => void>(),
      expireInvite: vi.fn<() => void>(),
    },
    invite: INVITE,
    inviteUntil: start + 1200,
  });
  const { container } = render(Page);
  await userEvent.setup().click(screen.getByRole("button", { name: "招待コードを作る" }));
  await waitFor(
    () => {
      expect(screen.getByText("コードの期限が切れました。もう一度作ってください。")).toBeTruthy();
    },
    { timeout: 4000 },
  );
  // 時計が期限の前に戻る。
  vi.spyOn(Date, "now").mockReturnValue(start);
  await sleep(2200);
  expect(screen.getByText("コードの期限が切れました。もう一度作ってください。")).toBeTruthy();
  expect(container.querySelector("svg")).toBeNull();
  expect(screen.queryByLabelText("招待コード")).toBeNull();
  await userEvent.setup().click(screen.getByRole("button", { name: "作り直す" }));
  expect(screen.getByRole("button", { name: "招待コードを作る" })).toBeTruthy();
});

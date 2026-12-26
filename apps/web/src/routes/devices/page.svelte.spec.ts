// oxlint-disable eslint/max-lines -- The device route tests share the account, SAS and camera fixtures.
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import type { KitJob } from "../../lib/ui/app.svelte.ts";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { fakeCamera } from "../../lib/camera/fake-camera.ts";
import { StorageStalledError } from "../../lib/storage/index.ts";
import { freshFactory, tab } from "../../lib/storage/test-support.ts";
import { installDialogShim } from "../../lib/ui/components/dialog-test-support.ts";
import { NOT_STARTED_TEXT, NotStarted } from "../../lib/ui/not-started.ts";
import { READ_STALLED_NOTICE } from "../../lib/ui/storage-stall.ts";

const now = 2_000_000;
type KitGiveUp = Awaited<ReturnType<NonNullable<KitJob["giveUp"]>>>;
type Offer = {
  finish: () => Promise<void>;
  giveUp?: (closed?: (outcome: KitGiveUp) => void) => Promise<KitGiveUp>;
  completed?: () => Promise<boolean>;
  pairs?: { user: string; signer: string };
  enrollments?: { user: string; signer: string };
};
const mocks = vi.hoisted(() => ({
  refresh: vi.fn<() => Promise<void>>(() => Promise.resolve()),
  settle: vi.fn<() => Promise<string>>(),
  members: undefined as ReadonlySet<string> | undefined,
  finish: vi.fn<() => Promise<void>>(),
  list: undefined as unknown,
  invite: vi.fn<(uri: string, origin: string) => unknown>(() => ({ device_key: "11".repeat(32) })),
  addDevice: vi.fn<(...args: unknown[]) => Promise<Offer>>(),
  offerSas: vi.fn<(...args: unknown[]) => Promise<never>>(),
  reason: null as "install" | "version" | null,
  unreachable: false,
  /** The account's main database: a real fake-indexeddb connection, so the add's probe really runs. */
  db: undefined as unknown,
}));

const kit = (state: "revocation_pending" | "active", at: number) => ({
  device_key: "11".repeat(32),
  name: "Kit",
  kind: "recovery_kit" as const,
  state,
  created_at: 0,
  kit_generation: 1,
  revocation_at: at,
  pairs: [],
});

vi.mock("../../lib/ui/app.svelte.ts", () => ({
  app: {
    phase: "ready",
    account: {
      accountId: "aa".repeat(32),
      api: { now: () => now, origin: "https://rime.example" },
      key: { publicKey: "22".repeat(32) },
      get rt() {
        return { db: mocks.db };
      },
    },
    get list() {
      return mocks.list;
    },
    get publishedMembers() {
      return mocks.members;
    },
    refreshDevices: mocks.refresh,
    refresh: () => Promise.resolve(mocks.unreachable ? undefined : mocks.list),
    refreshMembership: () => Promise.resolve(),
    settleKit: mocks.settle,
  },
}));
vi.mock("../../lib/account/index.ts", () => ({
  cancelRevocation: vi.fn<() => Promise<void>>(),
  cancelTransfer: vi.fn<() => Promise<void>>(),
  revokeDevice: vi.fn<() => Promise<void>>(),
  pairingInvite: (uri: string, origin: string) => mocks.invite(uri, origin),
  transfers: () => Promise.resolve({ outgoing: [], incoming: [] }),
}));
vi.mock("../../lib/platform/requirements.ts", async (original) => ({
  ...(await original<object>()),
  unsupportedReason: () => mocks.reason,
}));
vi.mock("../../lib/ui/device-flow.ts", () => ({
  addDevice: (...args: unknown[]) => mocks.addDevice(...args),
}));
vi.mock("../../lib/ui/sas-flow.ts", async (original) => ({
  ...(await original()),
  offerSas: (...args: unknown[]) => mocks.offerSas(...args),
}));

let camera = fakeCamera();
vi.mock("../../lib/camera/scanner.ts", async (original) => ({
  ...(await original()),
  browserDeps: () => camera.deps,
}));

const { default: Page } = await import("./+page.svelte");
const { app } = await import("../../lib/ui/app.svelte.ts");
const { SAFARI_TAB_NOTICE } = await import("../../lib/platform/requirements.ts");

// UI-S4（docs/ui-sheets.md 1 章）: 端末の追加と、端末の詳細（失効・失効の取り消し）はシートに移った。試験は、
// 一覧のボタンからシートを開いてから、今までと同じことを確かめる（jsdom の dialog は薄い差し替え）。
async function openAdd(): Promise<void> {
  await fireEvent.click(await screen.findByRole("button", { name: "端末を追加する" }));
}

async function openDevice(name: RegExp): Promise<void> {
  await fireEvent.click(await screen.findByRole("button", { name }));
}

let restoreDialog = (): void => {};

const listWith = (device: ReturnType<typeof kit>) => ({
  account_id: "aa".repeat(32),
  user_key: "bb".repeat(32),
  signer_key: "cc".repeat(32),
  devices: [device],
});

beforeEach(() => {
  restoreDialog = installDialogShim();
  mocks.db = tab(freshFactory());
  camera = fakeCamera();
  mocks.addDevice.mockResolvedValue({ finish: mocks.finish });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
});

afterEach(() => {
  cleanup();
  restoreDialog();
  document.body.removeAttribute("style");
  // The app outlives the page: a kit left waiting by one test would be resumed in the next.
  app.kitWait = undefined;
  sessionStorage.clear();
  mocks.members = undefined;
  mocks.reason = null;
  mocks.unreachable = false;
  vi.clearAllMocks();
});

test("a kit in its grace period shows the 4.6 message and can be cancelled", async () => {
  mocks.list = listWith(kit("revocation_pending", now + 3 * 86_400));
  render(Page);
  expect(await screen.findByText(/キットの失効が 3 日後 に効きます/u)).toBeTruthy();
  await openDevice(/^Kit/u);
  expect(screen.getByRole("button", { name: "失効を取り消す" })).toBeTruthy();
});

test("a list that could not be read shows its states as old ones and offers no cancellation", async () => {
  mocks.unreachable = true;
  mocks.members = new Set([kit("active", 0).device_key]);
  mocks.list = listWith(kit("revocation_pending", now + 3 * 86_400));
  render(Page);
  expect(await screen.findByText(/^端末の一覧を読めませんでした。/u)).toBeTruthy();
  expect(screen.getByText(/最後に読めたときは「失効の猶予中」/u)).toBeTruthy();
  const grace =
    "最後に読めたときの情報では、キットの失効が 3 日後 に効きます。心当たりがなければ取り消してください";
  expect(screen.getByText(grace)).toBeTruthy();
  await openDevice(/^Kit/u);
  expect(screen.getAllByText(grace)).toHaveLength(2);
  expect(screen.getByText("一覧を読み直せると、ここで失効を取り消せます。")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "失効を取り消す" })).toBeNull();
});

test("an unread list promises no cancellation of a kit whose grace has ended", async () => {
  mocks.unreachable = true;
  mocks.list = listWith(kit("revocation_pending", now));
  render(Page);
  await screen.findByText(/^端末の一覧を読めませんでした。/u);
  await openDevice(/^Kit/u);
  expect(screen.getByRole("button", { name: "失効する" })).toBeTruthy();
  expect(screen.queryByText(/失効を取り消せます/u)).toBeNull();
  expect(screen.queryByText(/に効きます/u)).toBeNull();
});

test("an unread list says a kit was awaiting publication only when that was read", async () => {
  mocks.unreachable = true;
  mocks.list = listWith(kit("active", 0));
  const never = render(Page);
  expect(
    await screen.findByText(/最後に読めたときは「有効」（権限ログの公開は未確認）/u),
  ).toBeTruthy();
  never.unmount();

  mocks.members = new Set();
  render(Page);
  expect(await screen.findByText(/最後に読めたときは「権限ログの公開待ち」/u)).toBeTruthy();
});

test("a stale list whose grace already ended shows no cancel button and refreshes", async () => {
  mocks.list = listWith(kit("revocation_pending", now));
  render(Page);
  expect(await screen.findByText(/失効の期限に達しました/u)).toBeTruthy();
  await openDevice(/^Kit/u);
  expect(screen.queryByRole("button", { name: "失効を取り消す" })).toBeNull();
  expect(screen.queryByText(/あと 1 時間/u)).toBeNull();
  await waitFor(() => {
    expect(mocks.refresh).toHaveBeenCalled();
  });
});

test("a kit's publication failure remains retryable without offering the kit again", async () => {
  mocks.list = {
    ...listWith(kit("active", 0)),
    devices: [
      kit("active", 0),
      { ...kit("active", 0), device_key: "33".repeat(32), state: "enrolling" },
    ],
  };
  mocks.settle.mockRejectedValueOnce(new Error("offline")).mockImplementationOnce(async () => {
    await mocks.finish();
    return "published";
  });
  mocks.finish.mockImplementationOnce(() => Promise.resolve());
  render(Page);
  await openAdd();
  await fireEvent.input(screen.getByLabelText("招待コード"), {
    target: { value: "rime-pair:test" },
  });
  await fireEvent.change(screen.getByLabelText("種類"), { target: { value: "recovery_kit" } });
  await fireEvent.click(screen.getByRole("button", { name: "追加する" }));

  await screen.findByText(/キットの権限ログを公開できませんでした/u);
  const retry = screen.getByRole("button", { name: "キットの権限ログの公開を再試行" });
  expect(mocks.finish).not.toHaveBeenCalled();
  await fireEvent.click(retry);
  expect(await screen.findByText(/復旧キットが有効になりました/u)).toBeTruthy();
  expect(screen.queryByText(/キットのページで/u, { selector: '[role="status"]' })).toBeNull();
  expect(mocks.settle).toHaveBeenCalledTimes(2);
  expect(mocks.finish).toHaveBeenCalledTimes(1);
});

test.each([
  {
    name: "the kit became active first",
    outcome: () => Promise.resolve<KitGiveUp>("active"),
    text: /このキットは有効で、取り消していません/u,
  },
  {
    name: "the answer is lost",
    outcome: () => Promise.reject<KitGiveUp>(new Error("offline")),
    text: /やめられたか、確かめられませんでした/u,
  },
])("giving up a kit when $name keeps the attempt and says so", async ({ outcome, text }) => {
  mocks.list = {
    ...listWith(kit("active", 0)),
    devices: [{ ...kit("active", 0), state: "enrolling" }],
  };
  mocks.settle.mockReturnValueOnce(new Promise(() => {}));
  const giveUp = vi.fn<() => Promise<KitGiveUp>>(outcome);
  mocks.addDevice.mockResolvedValue({ finish: mocks.finish, giveUp });
  render(Page);
  await openAdd();
  await fireEvent.input(screen.getByLabelText("招待コード"), {
    target: { value: "rime-pair:test" },
  });
  await fireEvent.change(screen.getByLabelText("種類"), { target: { value: "recovery_kit" } });
  await fireEvent.click(screen.getByRole("button", { name: "追加する" }));
  await fireEvent.click(await screen.findByRole("button", { name: "このキットをやめる" }));
  const question = await screen.findByRole("alertdialog", { name: "このキットをやめますか？" });
  expect(giveUp).not.toHaveBeenCalled();
  await fireEvent.click(within(question).getByRole("button", { name: "このキットをやめる" }));
  expect(await screen.findByText(text)).toBeTruthy();
  expect(giveUp).toHaveBeenCalledTimes(1);
  // Nothing is presented as ended: the attempt can still be continued or given up.
  expect(screen.getByRole("button", { name: "このキットをやめる" })).toBeTruthy();
});

const attempt = { user: "44".repeat(32), signer: "55".repeat(32) };
/** This page's attempt, kept while the user was on another page. */
function keepWaiting(
  account = "aa".repeat(32),
  giveUp: KitJob["giveUp"] = () => Promise.resolve("given-up"),
): void {
  app.kitWait = {
    account,
    key: "11".repeat(32),
    pairs: attempt,
    finish: mocks.finish,
    giveUp,
  };
}

async function pressGiveUp(): Promise<void> {
  await openAdd();
  await fireEvent.click(await screen.findByRole("button", { name: "このキットをやめる" }));
  const question = await screen.findByRole("alertdialog", { name: "このキットをやめますか？" });
  await fireEvent.click(within(question).getByRole("button", { name: "このキットをやめる" }));
}

async function giveUpInSheet(): Promise<void> {
  await pressGiveUp();
  await screen.findByText(/この画面で始めた、このキットの作成をやめました。/u);
}

const GIVEN_UP = /このキットの作成をやめました。/u;
const ENDED = /この画面で始めたキットの登録は、有効にならないまま終わりました。/u;

/** The list shows the end of the attempt while the cancel is still on its way. */
async function endsBeforeTheAnswer(): Promise<PromiseWithResolvers<KitGiveUp>> {
  mocks.list = makingKit();
  const settled = Promise.withResolvers<string>();
  const answer = Promise.withResolvers<KitGiveUp>();
  mocks.settle.mockReturnValueOnce(settled.promise);
  keepWaiting(undefined, () => answer.promise);
  render(Page);
  await pressGiveUp();
  settled.resolve("ended");
  expect(await screen.findByText(ENDED)).toBeTruthy();
  expect(screen.queryByText(GIVEN_UP)).toBeNull();
  return answer;
}

// t549 (gate): an attempt can also end by itself. Only the server's confirmation makes it "given up".
test("a wait that ends during the cancel is not called given up, and the cancel's failure is shown", async () => {
  const answer = await endsBeforeTheAnswer();
  answer.reject(new Error("503"));
  expect(await screen.findByText(/サーバーの答えを確かめられませんでした/u)).toBeTruthy();
  expect(screen.getByText(ENDED)).toBeTruthy();
  expect(screen.queryByText(GIVEN_UP)).toBeNull();
});

test("a cancel that the server confirms after the wait has ended is called given up", async () => {
  const answer = await endsBeforeTheAnswer();
  answer.resolve("given-up");
  expect(await screen.findByText(GIVEN_UP)).toBeTruthy();
  expect(screen.queryByText(ENDED)).toBeNull();
});

test("a cancel that only finds the attempt closed says that it has ended", async () => {
  mocks.list = makingKit();
  mocks.settle.mockReturnValueOnce(new Promise(() => {}));
  keepWaiting(undefined, () => Promise.resolve("ended"));
  render(Page);
  await pressGiveUp();
  expect(await screen.findByText(ENDED)).toBeTruthy();
  expect(screen.queryByText(GIVEN_UP)).toBeNull();
  expect(app.kitWait).toBeUndefined();
});

// Both offers of this page had closed, and the same code was pasted in a second registered page: the row is that page's
// attempt, and the file the user has just saved can be its working kit.
test("ending this page's attempt says nothing against a kit that another page is making", async () => {
  mocks.list = {
    ...listWith(kit("active", 0)),
    devices: [{ ...kit("active", 0), state: "enrolling" }],
  };
  mocks.settle.mockReturnValueOnce(new Promise(() => {}));
  keepWaiting();
  render(Page);
  await giveUpInSheet();
  const notice = screen.getByText(/このキットの作成をやめました。/u).textContent;
  expect(notice).toContain("一覧で「有効」と出るキットのファイルだけ");
  expect(notice).toContain("一覧で確かめてから削除");
  expect(notice).not.toMatch(/ファイルは使えない/u);
  // The other attempt's row stays, with nothing said about whose it is.
  expect(screen.getByText(/^まだ使えません。キットのページが開いていれば/u)).toBeTruthy();
});

test("another attempt's success is not reported as this page's", async () => {
  mocks.list = listWith(kit("active", 0));
  mocks.settle.mockResolvedValueOnce("other");
  keepWaiting();
  render(Page);
  expect(
    await screen.findByText(/^この画面で始めたキットの追加の待ちを終えました。/u),
  ).toBeTruthy();
  expect(screen.queryByText(/復旧キットが有効になりました|復旧キットを登録しました/u)).toBeNull();
  expect(app.kitWait).toBeUndefined();
});

test("a kit that another account was making is not resumed", async () => {
  mocks.list = listWith(kit("active", 0));
  keepWaiting("bb".repeat(32));
  render(Page);
  await screen.findByRole("button", { name: "端末を追加する" });
  expect(mocks.settle).not.toHaveBeenCalled();
  expect(app.kitWait).toBeUndefined();
});

const ids = { user: "66".repeat(32), signer: "77".repeat(32) };
const makingKit = () => ({
  ...listWith(kit("active", 0)),
  devices: [{ ...kit("active", 0), state: "enrolling" }],
});

// t549: the attempt lived in the page's memory only, so a reload left an empty form in the open sheet.
test("a kit that is being made goes on after a reload, until its wait ends", async () => {
  mocks.list = makingKit();
  mocks.settle.mockReturnValueOnce(new Promise(() => {}));
  mocks.addDevice.mockResolvedValue({ finish: mocks.finish, pairs: attempt, enrollments: ids });
  render(Page);
  await openAdd();
  await fireEvent.input(screen.getByLabelText("招待コード"), {
    target: { value: "rime-pair:secret-code" },
  });
  await fireEvent.change(screen.getByLabelText("種類"), { target: { value: "recovery_kit" } });
  await fireEvent.click(screen.getByRole("button", { name: "追加する" }));
  expect(await screen.findByText(/復旧キットを作成中です/u)).toBeTruthy();
  expect(JSON.stringify(sessionStorage)).not.toContain("secret-code");

  // The reload: a new document has neither the page nor the app's memory.
  cleanup();
  app.kitWait = undefined;
  const settled = Promise.withResolvers<string>();
  mocks.settle.mockReturnValueOnce(settled.promise);
  render(Page);
  expect(await screen.findByText(/復旧キットを作成中です/u)).toBeTruthy();
  const job = { account: "aa".repeat(32), key: "11".repeat(32), pairs: attempt };
  expect(mocks.settle).toHaveBeenLastCalledWith(expect.objectContaining(job), expect.anything());
  // This browser's records do not prove the attempt, so it cannot be given up: the sheet says how long that can last.
  await openAdd();
  expect(screen.queryByRole("button", { name: "このキットをやめる" })).toBeNull();
  expect(screen.getByText(/待ちが終わるまで 15 分ほどかかることがあります/u)).toBeTruthy();
  settled.resolve("published");
  await waitFor(() => {
    expect(sessionStorage).toHaveLength(0);
  });
});

test("without the attempt, the sheet says from the list that a kit is being made", async () => {
  mocks.list = makingKit();
  render(Page);
  await openAdd();
  const sheet = await screen.findByRole("dialog", { name: "端末を追加" });
  expect(within(sheet).getByText(/^作成中の復旧キットが一覧にあります。/u)).toBeTruthy();
  expect(screen.getByText(/^作成中です・全端末を失ったとき/u)).toBeTruthy();
  expect(mocks.settle).not.toHaveBeenCalled();
});

async function addBrowser(): Promise<void> {
  mocks.list = listWith(kit("active", 0));
  render(Page);
  await openAdd();
  await fireEvent.input(screen.getByLabelText("招待コード"), {
    target: { value: "rime-pair:test" },
  });
  await fireEvent.click(screen.getByRole("button", { name: "追加する" }));
}

test("an add that the browser ended at its start says that nothing was added, where the user can see it", async () => {
  mocks.addDevice.mockRejectedValueOnce(new NotStarted());
  const scrolled = vi.spyOn(Element.prototype, "scrollIntoView");
  await addBrowser();
  const alert = await screen.findByRole("alert");
  expect(alert.textContent.trim()).toBe(NOT_STARTED_TEXT);
  expect(scrolled.mock.contexts).toContain(alert);
});

test("a wait for a new browser that was cut off names no reason that was not checked", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    mocks.addDevice.mockResolvedValueOnce({
      finish: () => Promise.resolve(),
      completed: () => Promise.reject(new DOMException("cut off", "AbortError")),
    });
    await addBrowser();
    await vi.advanceTimersByTimeAsync(3000);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("追加の待ちが途中で終わりました。");
    expect(alert.textContent).not.toContain("時間");
  } finally {
    vi.useRealTimers();
  }
});

/** A kit of which only this half is registered. */
function halfRegistered(purpose: "user" | "signer"): void {
  const pair = {
    pair_id: attempt[purpose],
    purpose,
    state: "active",
    device_share: "02".padEnd(66, "1"),
  };
  mocks.list = {
    ...listWith(kit("active", 0)),
    devices: [{ ...kit("active", 0), state: "enrolling", pairs: [pair] }],
  };
}

test("t542: a kit given up on a page that was left during the clean-up is not shown as being made", async () => {
  halfRegistered("user");
  mocks.settle.mockReturnValue(new Promise(() => {}));
  // The server has closed the attempt, and the clean-up in this browser goes on.
  keepWaiting(undefined, (closed) => {
    closed?.("given-up");
    return new Promise(() => {});
  });
  try {
    render(Page);
    await pressGiveUp();
    await screen.findByRole("button", { name: "やめています…" });
    cleanup();
    render(Page);
    expect(await screen.findByText(/15 分ほどで自動的に「未完了」に変わります/u)).toBeTruthy();
    expect(mocks.settle).toHaveBeenCalledTimes(1);
  } finally {
    mocks.settle.mockReset();
  }
});

test.each(["published", "other"])(
  "t542: a wait that ends as %s takes the unanswered give-up off the screen",
  async (result) => {
    halfRegistered("user");
    const settled = Promise.withResolvers<string>();
    mocks.settle.mockReturnValueOnce(settled.promise);
    keepWaiting(undefined, () => Promise.reject(new Error("offline")));
    render(Page);
    await pressGiveUp();
    await screen.findByText(/やめられたか、確かめられませんでした/u);
    settled.resolve(result);
    await waitFor(() => {
      expect(screen.queryByText(/やめられたか、確かめられませんでした/u)).toBeNull();
    });
  },
);

test.each(["user", "signer"] as const)(
  "a kit given up after only its %s half was registered is shown as unusable, not as being made",
  async (purpose) => {
    halfRegistered(purpose);
    mocks.settle.mockReturnValueOnce(new Promise(() => {}));
    keepWaiting();
    render(Page);
    await giveUpInSheet();
    expect(screen.getByText(/復旧キット・片方だけ登録（使えません）/u)).toBeTruthy();
    expect(screen.getByText(/15 分ほどで自動的に「未完了」に変わります/u)).toBeTruthy();
    expect(screen.queryByText(/追加中|作成中|そこで続けてください/u)).toBeNull();
  },
);

test("a wait that ends because the storage stopped answering says so and keeps the attempt", async () => {
  mocks.list = {
    ...listWith(kit("active", 0)),
    devices: [{ ...kit("active", 0), state: "enrolling" }],
  };
  mocks.settle.mockRejectedValueOnce(new StorageStalledError("main-db-probe", "readwrite"));
  keepWaiting();
  render(Page);
  expect(await screen.findByText(READ_STALLED_NOTICE)).toBeTruthy();
  expect(screen.getByRole("button", { name: "作成中のキットを開く" })).toBeTruthy();
});

test("an activated kit appears as awaiting publication until its key is in a verified checkpoint", async () => {
  mocks.list = { ...listWith(kit("active", 0)), current_kit_generation: 1 };
  const waiting = render(Page);
  expect(await screen.findByText(/復旧キット・権限ログの公開待ち/u)).toBeTruthy();
  expect(screen.queryByText(/世代 1（最新）/u)).toBeNull();
  waiting.unmount();

  mocks.members = new Set([kit("active", 0).device_key]);
  render(Page);
  expect(await screen.findByText(/復旧キット・有効.*世代 1（最新）/u)).toBeTruthy();
});

const INVITE = "rime-pair:abc";
mocks.list = undefined;

test("scanning a valid invite fills the field and registers nothing until 追加する", async () => {
  mocks.list = listWith(kit("active", 0));
  render(Page);
  await openAdd();
  await fireEvent.click(await screen.findByRole("button", { name: "QR を読み取る" }));
  await waitFor(() => {
    expect(camera.workers[0]?.posted.length).toBeGreaterThan(0);
  });
  expect(camera.requests[0]).toEqual({
    video: { facingMode: { ideal: "environment" } },
    audio: false,
  });
  camera.workers[0]?.detect(INVITE);
  await waitFor(() => {
    expect(screen.getByLabelText<HTMLTextAreaElement>("招待コード").value).toBe(INVITE);
  });
  expect(mocks.invite).toHaveBeenCalledWith(INVITE, "https://rime.example");
  expect(mocks.addDevice).not.toHaveBeenCalled();
  expect(camera.allStopped()).toBe(true);
  expect(camera.workers[0]?.terminated).toBe(1);
  expect(screen.queryByLabelText("カメラの映像")).toBeNull();
});

test("a QR for another purpose is refused without filling the field or echoing its text", async () => {
  mocks.list = listWith(kit("active", 0));
  mocks.invite.mockImplementationOnce(() => {
    throw new Error("invalid");
  });
  render(Page);
  await openAdd();
  await fireEvent.click(await screen.findByRole("button", { name: "QR を読み取る" }));
  await waitFor(() => {
    expect(camera.workers[0]?.posted.length).toBeGreaterThan(0);
  });
  camera.workers[0]?.detect("https://example.com/secret-token");
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("端末を追加する QR コードではありません");
  expect(document.body.textContent).not.toContain("secret-token");
  expect(screen.getByLabelText<HTMLTextAreaElement>("招待コード").value).toBe("");
  expect(camera.allStopped()).toBe(true);
});

test("a refused camera leaves QR paste and explicit SAS selection available", async () => {
  mocks.list = listWith(kit("active", 0));
  camera.deny("NotAllowedError");
  render(Page);
  await openAdd();
  await fireEvent.click(await screen.findByRole("button", { name: "QR を読み取る" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("カメラの使用が許可されませんでした");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "絵文字で照合する" }).disabled).toBe(
    true,
  );
  expect(screen.getByLabelText<HTMLInputElement>("照合コード（8 桁の数字）").disabled).toBe(false);
  expect(screen.getByLabelText<HTMLTextAreaElement>("招待コード").disabled).toBe(false);
});

test("SAS accepts pasted digits with surrounding spaces and hands on only the sid they stand for", async () => {
  mocks.list = listWith(kit("active", 0));
  mocks.offerSas.mockRejectedValue(new Error("test offer stopped"));
  render(Page);
  await openAdd();
  const code = screen.getByLabelText<HTMLInputElement>("照合コード（8 桁の数字）");
  const submit = screen.getByRole<HTMLButtonElement>("button", { name: "絵文字で照合する" });
  const user = userEvent.setup();
  await user.click(code);
  await user.paste("  3141 5926  ");
  expect(code.value).toBe("31415926");
  expect(submit.disabled).toBe(false);
  expect(mocks.offerSas).not.toHaveBeenCalled();
  await fireEvent.click(submit);
  await waitFor(() => {
    expect(mocks.offerSas.mock.calls[0]?.[1]).toBe("24fed5b38c0a0f0abb95a06382ef525c");
  });
});

test("leaving the page while the permission prompt is open stops the late stream", async () => {
  mocks.list = listWith(kit("active", 0));
  const grant = camera.hold();
  const view = render(Page);
  await openAdd();
  await fireEvent.click(await screen.findByRole("button", { name: "QR を読み取る" }));
  await waitFor(() => {
    expect(camera.requests).toHaveLength(1);
  });
  view.unmount();
  grant();
  await waitFor(() => {
    expect(camera.allStopped()).toBe(true);
  });
  expect(camera.workers).toHaveLength(0);
});

test("cancelling stops every track and the worker", async () => {
  mocks.list = listWith(kit("active", 0));
  render(Page);
  await openAdd();
  await fireEvent.click(await screen.findByRole("button", { name: "QR を読み取る" }));
  await waitFor(() => {
    expect(camera.workers).toHaveLength(1);
  });
  await fireEvent.click(screen.getByRole("button", { name: "やめる" }));
  expect(camera.allStopped()).toBe(true);
  expect(camera.workers[0]?.terminated).toBe(1);
});

test("a double detection fills the field once", async () => {
  mocks.list = listWith(kit("active", 0));
  render(Page);
  await openAdd();
  await fireEvent.click(await screen.findByRole("button", { name: "QR を読み取る" }));
  await waitFor(() => {
    expect(camera.workers[0]?.posted.length).toBeGreaterThan(0);
  });
  const worker = camera.workers[0];
  worker?.detect(INVITE);
  worker?.detect("rime-pair:second");
  await waitFor(() => {
    expect(screen.getByLabelText<HTMLTextAreaElement>("招待コード").value).toBe(INVITE);
  });
  expect(mocks.invite).toHaveBeenCalledTimes(1);
});

test("追加する is disabled while the camera is open, so a late detection cannot be wiped by add()", async () => {
  mocks.list = listWith(kit("active", 0));
  render(Page);
  await openAdd();
  const add = await screen.findByRole<HTMLButtonElement>("button", { name: "追加する" });
  const field = screen.getByLabelText<HTMLTextAreaElement>("招待コード");
  await fireEvent.input(field, { target: { value: INVITE } });
  expect(add.disabled).toBe(false);
  await fireEvent.click(screen.getByRole("button", { name: "QR を読み取る" }));
  await waitFor(() => {
    expect(camera.workers[0]?.posted.length).toBeGreaterThan(0);
  });
  expect(add.disabled).toBe(true);
  await fireEvent.click(add);
  expect(mocks.addDevice).not.toHaveBeenCalled();
  await fireEvent.click(screen.getByRole("button", { name: "やめる" }));
  expect(add.disabled).toBe(false);
});

test("hiding the page or pagehide stops every track and sends the user to the paste field", async () => {
  mocks.list = listWith(kit("active", 0));
  const hidden = vi.spyOn(document, "visibilityState", "get");
  render(Page);
  await openAdd();
  await fireEvent.click(await screen.findByRole("button", { name: "QR を読み取る" }));
  await waitFor(() => {
    expect(camera.workers[0]?.posted.length).toBeGreaterThan(0);
  });
  hidden.mockReturnValue("hidden");
  document.dispatchEvent(new Event("visibilitychange"));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "招待コードを貼り付けてください",
  );
  expect(camera.allStopped()).toBe(true);
  expect(camera.workers[0]?.terminated).toBe(1);
  expect(screen.queryByLabelText("カメラの映像")).toBeNull();
  hidden.mockRestore();

  // pagehide（ページを離れる・ロック）も同じ。
  await fireEvent.click(screen.getByRole("button", { name: "QR を読み取る" }));
  await waitFor(() => {
    expect(camera.workers[1]?.posted.length).toBeGreaterThan(0);
  });
  window.dispatchEvent(new Event("pagehide"));
  await waitFor(() => {
    expect(camera.workers[1]?.terminated).toBe(1);
  });
  expect(camera.allStopped()).toBe(true);
});

// t460: キットで復旧した Safari のタブ（N）にだけ、署名と通知が使えないことと次の手順を出す（L73: 事実だけ）。
test.each([
  { reason: "install" as const, shown: true },
  { reason: null, shown: false },
])("the Safari tab notice is shown only in the tab (reason $reason)", async ({ reason, shown }) => {
  mocks.reason = reason;
  mocks.list = listWith(kit("active", 0));
  render(Page);
  expect(await screen.findByRole("button", { name: "端末を追加する" })).toBeTruthy();
  expect(screen.queryByText(SAFARI_TAB_NOTICE) !== null).toBe(shown);
});

test("the Safari tab notice promises no notification and leads to the remaining steps", async () => {
  expect(SAFARI_TAB_NOTICE).toContain("署名と通知は使えません");
  expect(SAFARI_TAB_NOTICE).not.toMatch(/届きます|届く|受け取れ|通知されます/u);
  mocks.reason = "install";
  mocks.list = listWith(kit("active", 0));
  render(Page);
  expect(
    (await screen.findByRole("link", { name: "復旧の続きを開く" })).getAttribute("href"),
  ).toMatch(/\/recover$/u);
});

// oxlint-disable eslint/max-lines-per-function, eslint/max-lines, import/max-dependencies -- each case walks one stalled add on the real page
// B1 (t477 Q1, t478): an add from 「端末」 never waits forever with no text when the main database is stalled.
// The database is a real fake-indexeddb connection; `holdReadwrites` models a frozen client that holds a readwrite.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { ApiFailure } from "../../lib/api/index.ts";
import { RegistrationBusy, type Connection } from "../../lib/storage/index.ts";
import { REGISTRATION_BUSY_TEXT } from "../../lib/ui/registration-busy.ts";
import { DB_NAME } from "../../lib/storage/schema.ts";
import {
  freshFactory,
  holdReadwrites,
  stallTransactions,
  tab,
  type TransactionStall,
} from "../../lib/storage/test-support.ts";
import { installDialogShim } from "../../lib/ui/components/dialog-test-support.ts";
import {
  ADD_PREPARING_UNCONFIRMED_NOTICE,
  ADD_PREPARING_WATCHDOG_MS,
} from "../../lib/ui/device-sheets.ts";
import { KIT_PREPARING_GUARD, KIT_WAITING_NOTICE } from "../../lib/ui/kit-sheet-texts.ts";
import { READ_STALLED_NOTICE } from "../../lib/ui/storage-stall.ts";

type Job = { finish: () => Promise<void>; completed: () => Promise<boolean> };
const mocks = vi.hoisted(() => ({
  settle: vi.fn<() => Promise<string>>(),
  finish: vi.fn<() => Promise<void>>(),
  list: undefined as unknown,
  addDevice: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  offerSas: vi.fn<(...args: unknown[]) => Promise<never>>(),
  db: undefined as unknown,
}));

const kit = {
  device_key: "11".repeat(32),
  name: "Kit",
  kind: "recovery_kit" as const,
  // These tests wait for the kit page: the kit is offered but not active yet.
  state: "enrolling" as const,
  created_at: 0,
  kit_generation: 1,
  revocation_at: 0,
  pairs: [],
};

// The sheets go through the router; a plain history stand-in lets a sheet close in the test.
vi.mock("$app/navigation", () => ({
  beforeNavigate: () => {},
  afterNavigate: () => {},
  goto: (path: string) => {
    history.replaceState(null, "", path);
    return Promise.resolve();
  },
  replaceState: (path: string) => {
    history.replaceState(null, "", path);
  },
  pushState: (path: string) => {
    history.pushState(null, "", path);
  },
}));
vi.mock("../../lib/ui/app.svelte.ts", () => ({
  app: {
    phase: "ready",
    account: {
      accountId: "aa".repeat(32),
      api: { now: () => 2_000_000, origin: "https://rime.example" },
      key: { publicKey: "22".repeat(32) },
      get rt() {
        return { db: mocks.db };
      },
    },
    get list() {
      return mocks.list;
    },
    publishedMembers: undefined,
    refreshDevices: () => Promise.resolve(),
    refresh: () => Promise.resolve(mocks.list),
    refreshMembership: () => Promise.resolve(),
    settleKit: mocks.settle,
  },
}));
vi.mock("../../lib/account/index.ts", () => ({
  cancelRevocation: vi.fn<() => Promise<void>>(),
  cancelTransfer: vi.fn<() => Promise<void>>(),
  revokeDevice: vi.fn<() => Promise<void>>(),
  // The key follows the invite it is given, so a kit key derived from another invite is visible.
  pairingInvite: (invite: string) => ({
    device_key: invite === "rime-pair:test" ? "11".repeat(32) : "22".repeat(32),
  }),
  transfers: () => Promise.resolve({ outgoing: [], incoming: [] }),
}));
vi.mock("../../lib/ui/device-flow.ts", () => ({
  addDevice: (...args: unknown[]) => mocks.addDevice(...args),
}));
vi.mock("../../lib/ui/sas-flow.ts", async (original) => ({
  ...(await original()),
  offerSas: (...args: unknown[]) => mocks.offerSas(...args),
}));

const { default: Page } = await import("./+page.svelte");
const { app } = await import("../../lib/ui/app.svelte.ts");

let restoreDialog = (): void => {};
let stall: TransactionStall | undefined;

beforeEach(() => {
  restoreDialog = installDialogShim();
  mocks.db = tab(freshFactory());
  mocks.list = {
    account_id: "aa".repeat(32),
    user_key: "bb".repeat(32),
    signer_key: "cc".repeat(32),
    devices: [kit],
  };
  mocks.finish.mockResolvedValue();
  mocks.settle.mockReturnValue(new Promise(() => {}));
});

afterEach(() => {
  vi.useRealTimers();
  stall?.restore();
  stall = undefined;
  cleanup();
  restoreDialog();
  document.body.removeAttribute("style");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the connection made in beforeEach
  (mocks.db as Connection).close();
  // The app outlives the page: a kit left waiting by one test would be resumed in the next.
  app.kitWait = undefined;
  vi.clearAllMocks();
  mocks.addDevice.mockReset();
  mocks.offerSas.mockReset();
});

async function press(kind: "recovery_kit" | "browser"): Promise<HTMLButtonElement> {
  render(Page);
  await fireEvent.click(await screen.findByRole("button", { name: "端末を追加する" }));
  await fireEvent.input(screen.getByLabelText("招待コード"), {
    target: { value: "rime-pair:test" },
  });
  await fireEvent.change(screen.getByLabelText("種類"), { target: { value: kind } });
  const add = screen.getByRole<HTMLButtonElement>("button", { name: "追加する" });
  await fireEvent.click(add);
  return add;
}

/** The add passed its probe and is waiting on `addDevice` (the bound's timer is armed). */
async function preparing(calls = 1): Promise<void> {
  await waitFor(() => {
    expect(mocks.addDevice).toHaveBeenCalledTimes(calls);
  });
}

/** Fake only the timers the page's watchdog uses: the fake database and the testing library keep running. */
function fakeWatchdog(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
}

test.each(["recovery_kit", "browser"] as const)(
  "a stalled main database shows the stall text within about 2 s and starts no request (%s)",
  async (kind) => {
    stall = holdReadwrites(DB_NAME);
    const started = Date.now();
    const add = await press(kind);
    expect(await screen.findByText(READ_STALLED_NOTICE, {}, { timeout: 5000 })).toBeTruthy();
    expect(Date.now() - started).toBeLessThan(4500);
    expect(mocks.addDevice).not.toHaveBeenCalled();
    // The sheet is free again: nothing is preparing and the button can be pressed.
    await waitFor(() => {
      expect(add.disabled).toBe(false);
    });
    expect(screen.queryByRole("button", { name: "追加を中止" })).toBeNull();
  },
);

test("a stalled main database also stops 「絵文字で照合する」 before any request", async () => {
  stall = holdReadwrites(DB_NAME);
  render(Page);
  await fireEvent.click(await screen.findByRole("button", { name: "端末を追加する" }));
  await fireEvent.input(screen.getByLabelText("照合コード（8 桁の数字）"), {
    target: { value: "01234567" },
  });
  await fireEvent.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  expect(await screen.findByText(READ_STALLED_NOTICE, {}, { timeout: 5000 })).toBeTruthy();
  expect(mocks.offerSas).not.toHaveBeenCalled();
});

test("a healthy add is unchanged: no stall text, the kit waits for publication", async () => {
  mocks.addDevice.mockResolvedValue({ finish: mocks.finish });
  await press("recovery_kit");
  expect(await screen.findByText(KIT_WAITING_NOTICE)).toBeTruthy();
  expect(mocks.addDevice).toHaveBeenCalledTimes(1);
  expect(mocks.addDevice.mock.calls[0]?.slice(1, 4)).toEqual([
    "rime-pair:test",
    "新しい端末",
    "recovery_kit",
  ]);
  expect(screen.queryByText(READ_STALLED_NOTICE)).toBeNull();
  expect(screen.queryByText(ADD_PREPARING_UNCONFIRMED_NOTICE)).toBeNull();
  expect(mocks.settle).toHaveBeenCalledTimes(1);
});

test("an addDevice that never settles frees the sheet at the bound with the unconfirmed text", async () => {
  fakeWatchdog();
  mocks.addDevice.mockReturnValue(new Promise(() => {}));
  const add = await press("recovery_kit");
  await preparing();
  // Preparing: the button is disabled and the sheet holds on to the preparing guard.
  expect(add.disabled).toBe(true);
  expect(
    screen.getAllByRole("button", { name: KIT_PREPARING_GUARD.closeLabel }).length,
  ).toBeGreaterThan(0);
  expect(screen.queryByText(ADD_PREPARING_UNCONFIRMED_NOTICE)).toBeNull();

  await vi.advanceTimersByTimeAsync(ADD_PREPARING_WATCHDOG_MS - 1);
  expect(add.disabled).toBe(true);
  expect(screen.queryByText(ADD_PREPARING_UNCONFIRMED_NOTICE)).toBeNull();

  await vi.advanceTimersByTimeAsync(1);
  const text = await screen.findByText(ADD_PREPARING_UNCONFIRMED_NOTICE);
  expect(text.getAttribute("role")).toBe("alert");
  expect(add.disabled).toBe(false);
  // Fact only: neither "failed" nor "nothing was saved".
  expect(ADD_PREPARING_UNCONFIRMED_NOTICE).not.toMatch(
    /失敗|できませんでした|保存していません|されていません/u,
  );
  expect(ADD_PREPARING_UNCONFIRMED_NOTICE).toContain("確認できていません");
  expect(ADD_PREPARING_UNCONFIRMED_NOTICE).toContain("開き直");
  // The preparing guard is gone: the sheet closes without the confirmation window.
  expect(screen.queryByRole("button", { name: KIT_PREPARING_GUARD.closeLabel })).toBeNull();
  expect(ADD_PREPARING_WATCHDOG_MS).toBe(60_000);
});

test("a second add after the bound reaches addDevice again and shows RegistrationBusy's text, not a second claim", async () => {
  fakeWatchdog();
  mocks.addDevice
    .mockReturnValueOnce(new Promise(() => {}))
    .mockRejectedValueOnce(new RegistrationBusy());
  const add = await press("recovery_kit");
  await preparing();
  await vi.advanceTimersByTimeAsync(ADD_PREPARING_WATCHDOG_MS);
  await screen.findByText(ADD_PREPARING_UNCONFIRMED_NOTICE);

  await fireEvent.click(add);
  expect(await screen.findByText(REGISTRATION_BUSY_TEXT)).toBeTruthy();
  expect(screen.queryByText(/予期しない問題/u)).toBeNull();
  expect(screen.queryByText(ADD_PREPARING_UNCONFIRMED_NOTICE)).toBeNull();
  expect(mocks.addDevice).toHaveBeenCalledTimes(2);
  expect(add.disabled).toBe(false);
});

test("a late resolution after the bound continues to the publication wait and replaces the text", async () => {
  fakeWatchdog();
  const late = Promise.withResolvers<Job>();
  mocks.addDevice.mockReturnValue(late.promise);
  await press("recovery_kit");
  await preparing();
  await vi.advanceTimersByTimeAsync(ADD_PREPARING_WATCHDOG_MS);
  await screen.findByText(ADD_PREPARING_UNCONFIRMED_NOTICE);

  late.resolve({ finish: mocks.finish, completed: () => Promise.resolve(false) });
  expect(await screen.findByText(KIT_WAITING_NOTICE)).toBeTruthy();
  expect(screen.queryByText(ADD_PREPARING_UNCONFIRMED_NOTICE)).toBeNull();
  expect(mocks.settle).toHaveBeenCalledTimes(1);
  expect((mocks.settle.mock.calls as unknown[][])[0]?.[0]).toMatchObject({ key: "11".repeat(32) });
});

test("a late failure after the bound replaces the text with its own", async () => {
  fakeWatchdog();
  const late = Promise.withResolvers<Job>();
  mocks.addDevice.mockReturnValue(late.promise);
  await press("recovery_kit");
  await preparing();
  await vi.advanceTimersByTimeAsync(ADD_PREPARING_WATCHDOG_MS);
  await screen.findByText(ADD_PREPARING_UNCONFIRMED_NOTICE);

  late.reject(new RegistrationBusy());
  expect(await screen.findByText(REGISTRATION_BUSY_TEXT)).toBeTruthy();
  expect(screen.queryByText(ADD_PREPARING_UNCONFIRMED_NOTICE)).toBeNull();
});

test("the busy text is fact only and true whether this tab's earlier add or another tab holds the lock", () => {
  expect(REGISTRATION_BUSY_TEXT).not.toMatch(/別のタブ|予期しない|失敗|保存していません/u);
  expect(REGISTRATION_BUSY_TEXT).toContain("まだ終わっていません");
  expect(REGISTRATION_BUSY_TEXT).toContain("開き直");
});

// t483 P2-1 (condition A): the orphan is stuck before the lock. A newer add goes live; the orphan's late outcome must
// not touch the newer add's text.
const lateOutcomes = [
  {
    name: "rejects",
    settle: (late: PromiseWithResolvers<Job>, _job: Job) => {
      late.reject(new TypeError("late"));
    },
    finished: 0,
  },
  {
    name: "resolves",
    settle: (late: PromiseWithResolvers<Job>, job: Job) => {
      late.resolve(job);
    },
    finished: 1,
  },
];

test.each(lateOutcomes)(
  "an orphan that $name while a newer add is live leaves the newer add's text alone",
  async ({ settle, finished }) => {
    fakeWatchdog();
    const late = Promise.withResolvers<Job>();
    const second = { finish: vi.fn<() => Promise<void>>(() => Promise.resolve()) };
    mocks.addDevice
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce({ ...second, completed: () => Promise.resolve(false) });
    const add = await press("browser");
    await preparing();
    await vi.advanceTimersByTimeAsync(ADD_PREPARING_WATCHDOG_MS);
    await screen.findByText(ADD_PREPARING_UNCONFIRMED_NOTICE);

    await fireEvent.click(add);
    const waiting = "追加の準備ができました。新しい端末の画面で完了を待っています。";
    expect(await screen.findByText(waiting)).toBeTruthy();

    settle(late, { finish: mocks.finish, completed: () => Promise.resolve(false) });
    await vi.advanceTimersByTimeAsync(10);
    expect(screen.getByText(waiting)).toBeTruthy();
    expect(screen.queryByText(/TypeError|予期しない問題/u)).toBeNull();
    // The orphan's job is ended, not adopted: the live add keeps its single job.
    expect(mocks.finish).toHaveBeenCalledTimes(finished);
    expect(second.finish).not.toHaveBeenCalled();
  },
);

// t483 P2-3: a press that only ends in RegistrationBusy took nothing over from the orphan, so the orphan's later
// outcome still counts: a success is adopted (no ticket is cancelled) and replaces the busy text.
test.each([
  {
    kind: "recovery_kit" as const,
    waiting: KIT_WAITING_NOTICE,
    settles: 1,
  },
  {
    kind: "browser" as const,
    waiting: "追加の準備ができました。新しい端末の画面で完了を待っています。",
    settles: 0,
  },
])(
  "a busy press, then the orphan resolves ($kind): it is adopted and replaces the busy text",
  async ({ kind, waiting, settles }) => {
    fakeWatchdog();
    const late = Promise.withResolvers<Job>();
    mocks.addDevice.mockReturnValueOnce(late.promise).mockRejectedValueOnce(new RegistrationBusy());
    const add = await press(kind);
    await preparing();
    await vi.advanceTimersByTimeAsync(ADD_PREPARING_WATCHDOG_MS);
    await screen.findByText(ADD_PREPARING_UNCONFIRMED_NOTICE);
    await fireEvent.click(add);
    await screen.findByText(REGISTRATION_BUSY_TEXT);

    late.resolve({ finish: mocks.finish, completed: () => Promise.resolve(false) });
    expect(await screen.findByText(waiting)).toBeTruthy();
    expect(screen.queryByText(REGISTRATION_BUSY_TEXT)).toBeNull();
    // Not ended: ending a QR job cancels its offered tickets.
    expect(mocks.finish).not.toHaveBeenCalled();
    expect(mocks.settle).toHaveBeenCalledTimes(settles);
  },
);

test("a busy press, then the orphan rejects: its own text replaces the busy text", async () => {
  fakeWatchdog();
  const late = Promise.withResolvers<Job>();
  mocks.addDevice.mockReturnValueOnce(late.promise).mockRejectedValueOnce(new RegistrationBusy());
  const add = await press("recovery_kit");
  await preparing();
  await vi.advanceTimersByTimeAsync(ADD_PREPARING_WATCHDOG_MS);
  await screen.findByText(ADD_PREPARING_UNCONFIRMED_NOTICE);
  await fireEvent.click(add);
  await screen.findByText(REGISTRATION_BUSY_TEXT);

  late.reject(new ApiFailure("network"));
  expect(
    await screen.findByText("サーバーに接続できません。接続を確認して、もう一度試してください。"),
  ).toBeTruthy();
  expect(screen.queryByText(REGISTRATION_BUSY_TEXT)).toBeNull();
});

// t483 question: a kit add retried with the same invite while the earlier enrollment is still pending on the
// server. The server answers `conflict` (it holds one open enrollment per recipient and purpose), which the page
// states in its own words, not as an unexpected problem.
test("a retried kit add that the server refuses as a conflict shows the conflict text", async () => {
  mocks.addDevice.mockRejectedValueOnce(new ApiFailure("conflict"));
  await press("recovery_kit");
  expect(
    await screen.findByText("ほかの操作と重なりました。一覧を更新して、もう一度試してください。"),
  ).toBeTruthy();
  expect(screen.queryByText(/予期しない問題/u)).toBeNull();
});

// The orphan's token: a newer add went live and ended, so nothing is live, but the orphan is no longer the current add.
test("an orphan that resolves after a newer add has come and gone is ended, not adopted", async () => {
  fakeWatchdog();
  const late = Promise.withResolvers<Job>();
  const second = vi.fn<() => Promise<void>>(() => Promise.resolve());
  mocks.addDevice
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce({ finish: second, completed: () => Promise.resolve(false) });
  const add = await press("recovery_kit");
  await preparing();
  await vi.advanceTimersByTimeAsync(ADD_PREPARING_WATCHDOG_MS);
  await screen.findByText(ADD_PREPARING_UNCONFIRMED_NOTICE);

  await fireEvent.change(screen.getByLabelText("種類"), { target: { value: "browser" } });
  await fireEvent.click(add);
  await screen.findByText("追加の準備ができました。新しい端末の画面で完了を待っています。");
  await fireEvent.click(screen.getByRole("button", { name: "追加をやめる" }));
  await waitFor(() => {
    expect(second).toHaveBeenCalledTimes(1);
  });

  late.resolve({ finish: mocks.finish, completed: () => Promise.resolve(false) });
  await vi.advanceTimersByTimeAsync(10);
  expect(screen.queryByText(KIT_WAITING_NOTICE)).toBeNull();
  expect(mocks.settle).not.toHaveBeenCalled();
  expect(mocks.finish).toHaveBeenCalledTimes(1);
});

// A SAS comparison is live (token unchanged): the orphan's late outcome must not write over it.
test("an orphan that resolves while a SAS attempt is live is ended, not adopted", async () => {
  fakeWatchdog();
  const late = Promise.withResolvers<Job>();
  mocks.addDevice.mockReturnValueOnce(late.promise);
  mocks.offerSas.mockReturnValue(new Promise(() => {}));
  await press("recovery_kit");
  await preparing();
  await vi.advanceTimersByTimeAsync(ADD_PREPARING_WATCHDOG_MS);
  await screen.findByText(ADD_PREPARING_UNCONFIRMED_NOTICE);

  await fireEvent.change(screen.getByLabelText("種類"), { target: { value: "browser" } });
  await fireEvent.input(screen.getByLabelText("照合コード（8 桁の数字）"), {
    target: { value: "01234567" },
  });
  await fireEvent.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  await waitFor(() => {
    expect(mocks.offerSas).toHaveBeenCalledTimes(1);
  });

  late.resolve({ finish: mocks.finish, completed: () => Promise.resolve(false) });
  await vi.advanceTimersByTimeAsync(10);
  expect(screen.queryByText(KIT_WAITING_NOTICE)).toBeNull();
  expect(mocks.settle).not.toHaveBeenCalled();
  expect(mocks.finish).toHaveBeenCalledTimes(1);
});

// t483 P2-1 (condition B): the orphan resolves while a second press is still in its probe. The adopted job's text
// stays, and the second press starts nothing.
test("an orphan that resolves during a second press's probe keeps its text and the press starts nothing", async () => {
  fakeWatchdog();
  const late = Promise.withResolvers<Job>();
  mocks.addDevice.mockReturnValueOnce(late.promise);
  const add = await press("recovery_kit");
  await preparing();
  await vi.advanceTimersByTimeAsync(ADD_PREPARING_WATCHDOG_MS);
  await screen.findByText(ADD_PREPARING_UNCONFIRMED_NOTICE);

  // The second press's probe does not settle until the bound (the main database is held now).
  stall = holdReadwrites(DB_NAME);
  await fireEvent.click(add);
  await vi.advanceTimersByTimeAsync(100);
  late.resolve({ finish: mocks.finish, completed: () => Promise.resolve(false) });
  expect(await screen.findByText(KIT_WAITING_NOTICE)).toBeTruthy();
  await vi.advanceTimersByTimeAsync(3000);

  expect(screen.getByText(KIT_WAITING_NOTICE)).toBeTruthy();
  expect(screen.queryByText(READ_STALLED_NOTICE)).toBeNull();
  expect(mocks.addDevice).toHaveBeenCalledTimes(1);
  expect(mocks.settle).toHaveBeenCalledTimes(1);
});

// t483 P3-1: the late handlers act only in the page life that started the add (BFCache restore starts a new one).
test.each(lateOutcomes)(
  "an orphan that $name after a BFCache restore touches nothing",
  async ({ settle, finished }) => {
    fakeWatchdog();
    const late = Promise.withResolvers<Job>();
    mocks.addDevice.mockReturnValueOnce(late.promise);
    await press("recovery_kit");
    await preparing();
    await vi.advanceTimersByTimeAsync(ADD_PREPARING_WATCHDOG_MS);
    await screen.findByText(ADD_PREPARING_UNCONFIRMED_NOTICE);

    window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    await vi.advanceTimersByTimeAsync(10);
    expect(screen.queryByText(ADD_PREPARING_UNCONFIRMED_NOTICE)).toBeNull();

    settle(late, { finish: mocks.finish, completed: () => Promise.resolve(false) });
    await vi.advanceTimersByTimeAsync(10);
    expect(screen.queryByText(KIT_WAITING_NOTICE)).toBeNull();
    expect(screen.queryByText(/予期しない問題/u)).toBeNull();
    expect(mocks.settle).not.toHaveBeenCalled();
    expect(mocks.finish).toHaveBeenCalledTimes(finished);
  },
);

// t483 P3-1: a sheet closed during the SAS probe starts nothing and prints nothing.
test("closing the sheet during the SAS probe starts no SAS and shows no stall text", async () => {
  stall = holdReadwrites(DB_NAME);
  render(Page);
  await fireEvent.click(await screen.findByRole("button", { name: "端末を追加する" }));
  await fireEvent.input(screen.getByLabelText("照合コード（8 桁の数字）"), {
    target: { value: "01234567" },
  });
  await fireEvent.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  await fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
  await waitFor(
    () => {
      expect(screen.queryByRole("button", { name: "絵文字で照合する" })).toBeNull();
    },
    { timeout: 2000 },
  );
  // The probe's bound (2 s) passes with the sheet closed.
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 2600);
  });
  expect(mocks.offerSas).not.toHaveBeenCalled();
  expect(screen.queryByText(READ_STALLED_NOTICE)).toBeNull();
});

// t487 (Codex re-gate t484, P2): one device-add submission uses one version of the form. The inputs stay editable
// while the probe runs; the key, the check, the dispatch and the settlement all come from what was pressed.
type Form = { kind: "recovery_kit" | "browser"; name: string };

/**
 * Press 「追加する」 while the main database's readwrite is held (the real probe waits), and return once the probe's
 * transaction is held. `release` lets it finish within the probe's bound, so the add proceeds.
 */
async function pressDuringProbe({ kind, name }: Form): Promise<{ release: () => void }> {
  render(Page);
  await fireEvent.click(await screen.findByRole("button", { name: "端末を追加する" }));
  await fireEvent.input(screen.getByLabelText("招待コード"), {
    target: { value: "rime-pair:test" },
  });
  if (name !== "")
    await fireEvent.input(screen.getByLabelText("名前"), { target: { value: name } });
  await fireEvent.change(screen.getByLabelText("種類"), { target: { value: kind } });
  const held = stallTransactions(
    "late",
    (mode, database) => mode === "readwrite" && database === DB_NAME,
  );
  stall = held;
  await fireEvent.click(screen.getByRole("button", { name: "追加する" }));
  await waitFor(() => {
    expect(held.stalled).toBeGreaterThan(0);
  });
  expect(mocks.addDevice).not.toHaveBeenCalled();
  return {
    release: () => {
      held.release();
    },
  };
}

const QR_WAITING = "追加の準備ができました。新しい端末の画面で完了を待っています。";

test("a blank name stays 新しい端末 when a name is typed during the probe, and the typed name is kept", async () => {
  mocks.addDevice.mockResolvedValue({
    finish: mocks.finish,
    completed: () => Promise.resolve(false),
  });
  const probe = await pressDuringProbe({ kind: "browser", name: "" });
  await fireEvent.input(screen.getByLabelText("名前"), { target: { value: "あとで入れた名前" } });
  probe.release();
  expect(await screen.findByText(QR_WAITING)).toBeTruthy();
  expect(mocks.addDevice.mock.calls[0]?.slice(1, 4)).toEqual([
    "rime-pair:test",
    "新しい端末",
    "browser",
  ]);
  // The later edit is for the next add: the finished add does not wipe it.
  expect(screen.getByLabelText<HTMLInputElement>("名前").value).toBe("あとで入れた名前");
});

test("a typed name is not replaced by a later edit during the probe", async () => {
  mocks.addDevice.mockResolvedValue({
    finish: mocks.finish,
    completed: () => Promise.resolve(false),
  });
  const probe = await pressDuringProbe({ kind: "browser", name: "押した時の名前" });
  await fireEvent.input(screen.getByLabelText("名前"), { target: { value: "あとの名前" } });
  probe.release();
  await screen.findByText(QR_WAITING);
  expect(mocks.addDevice.mock.calls[0]?.[2]).toBe("押した時の名前");
  expect(screen.getByLabelText<HTMLInputElement>("名前").value).toBe("あとの名前");
});

test("an invite edited during the probe does not replace the submitted invite", async () => {
  mocks.addDevice.mockResolvedValue({
    finish: mocks.finish,
    completed: () => Promise.resolve(false),
  });
  const probe = await pressDuringProbe({ kind: "browser", name: "" });
  await fireEvent.input(screen.getByLabelText("招待コード"), {
    target: { value: "rime-pair:later" },
  });
  probe.release();
  await screen.findByText(QR_WAITING);
  expect(mocks.addDevice.mock.calls[0]?.[1]).toBe("rime-pair:test");
  expect(screen.getByLabelText<HTMLTextAreaElement>("招待コード").value).toBe("rime-pair:later");
});

test("a recovery kit stays a kit when the select changes to browser during the probe", async () => {
  mocks.addDevice.mockResolvedValue({
    finish: mocks.finish,
    completed: () => Promise.resolve(false),
  });
  const probe = await pressDuringProbe({ kind: "recovery_kit", name: "" });
  await fireEvent.change(screen.getByLabelText("種類"), { target: { value: "browser" } });
  probe.release();
  expect(await screen.findByText(KIT_WAITING_NOTICE)).toBeTruthy();
  expect(mocks.addDevice.mock.calls[0]?.[3]).toBe("recovery_kit");
  expect(mocks.settle).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(QR_WAITING)).toBeNull();
  // The later choice stays in the form for the next add.
  expect(screen.getByLabelText<HTMLSelectElement>("種類").value).toBe("browser");
});

test("a browser add stays a browser add when the select changes to kit during the probe", async () => {
  mocks.addDevice.mockResolvedValue({
    finish: mocks.finish,
    completed: () => Promise.resolve(false),
  });
  const probe = await pressDuringProbe({ kind: "browser", name: "" });
  await fireEvent.change(screen.getByLabelText("種類"), { target: { value: "recovery_kit" } });
  probe.release();
  expect(await screen.findByText(QR_WAITING)).toBeTruthy();
  expect(mocks.addDevice.mock.calls[0]?.[3]).toBe("browser");
  expect(mocks.settle).not.toHaveBeenCalled();
  expect(screen.queryByText(KIT_WAITING_NOTICE)).toBeNull();
  expect(screen.getByLabelText<HTMLSelectElement>("種類").value).toBe("recovery_kit");
});

test("a log basis typed during the probe is not checked for the submitted add", async () => {
  mocks.addDevice.mockResolvedValue({
    finish: mocks.finish,
    completed: () => Promise.resolve(false),
  });
  const probe = await pressDuringProbe({ kind: "browser", name: "" });
  // Not a valid basis: read live after the probe, it would fail the add before `addDevice`.
  await fireEvent.input(screen.getByLabelText("停止した端末の診断に出る照合情報"), {
    target: { value: "not-a-basis" },
  });
  probe.release();
  expect(await screen.findByText(QR_WAITING)).toBeTruthy();
  expect(mocks.addDevice).toHaveBeenCalledTimes(1);
});

test.each([
  { kind: "recovery_kit" as const, settles: 1 },
  { kind: "browser" as const, settles: 0 },
])(
  "closing the sheet during the probe does not change the submitted add ($kind)",
  async ({ kind, settles }) => {
    mocks.addDevice.mockResolvedValue({
      finish: mocks.finish,
      completed: () => Promise.resolve(false),
    });
    const probe = await pressDuringProbe({ kind, name: "押した時の名前" });
    // Closing clears the fields and puts the form back to the browser kind.
    await fireEvent.click(screen.getByRole("button", { name: "閉じる" }));
    await waitFor(() => {
      expect(screen.queryByLabelText("招待コード")).toBeNull();
    });
    probe.release();
    await waitFor(() => {
      expect(mocks.addDevice).toHaveBeenCalledTimes(1);
    });
    expect(mocks.addDevice.mock.calls[0]?.slice(1, 4)).toEqual([
      "rime-pair:test",
      "押した時の名前",
      kind,
    ]);
    // The kit's key comes from the submitted invite, not from the (now empty) field.
    const settled = (mocks.settle.mock.calls as unknown[][]).map(([job]) => job);
    expect(settled).toHaveLength(settles);
    for (const job of settled) expect(job).toMatchObject({ key: "11".repeat(32) });
  },
);

// t487 rework 1 (review t488, P3-1): the kit key follows the submitted invite.
test("a kit's key is the submitted invite's, not a later edit's", async () => {
  mocks.addDevice.mockResolvedValue({
    finish: mocks.finish,
    completed: () => Promise.resolve(false),
  });
  const probe = await pressDuringProbe({ kind: "recovery_kit", name: "" });
  await fireEvent.input(screen.getByLabelText("招待コード"), {
    target: { value: "rime-pair:later" },
  });
  probe.release();
  expect(await screen.findByText(KIT_WAITING_NOTICE)).toBeTruthy();
  expect(mocks.addDevice.mock.calls[0]?.[1]).toBe("rime-pair:test");
  expect((mocks.settle.mock.calls as unknown[][])[0]?.[0]).toMatchObject({ key: "11".repeat(32) });
});

// t487 rework 1 (review t488, P2-1): 「絵文字で照合する」 also probes first, with the inputs editable. It uses the name
// and the log basis from the press.
const VALID_BASIS = `${"aa".repeat(32)}:1:${"bb".repeat(32)}`;

/** Press 「絵文字で照合する」 while the main database's readwrite is held; return once the probe is held. */
async function pressSasDuringProbe(form: { name: string; basis: string }): Promise<{
  release: () => void;
}> {
  render(Page);
  await fireEvent.click(await screen.findByRole("button", { name: "端末を追加する" }));
  if (form.name !== "")
    await fireEvent.input(screen.getByLabelText("名前"), { target: { value: form.name } });
  if (form.basis !== "")
    await fireEvent.input(screen.getByLabelText("停止した端末の診断に出る照合情報"), {
      target: { value: form.basis },
    });
  await fireEvent.input(screen.getByLabelText("照合コード（8 桁の数字）"), {
    target: { value: "01234567" },
  });
  const held = stallTransactions(
    "late",
    (mode, database) => mode === "readwrite" && database === DB_NAME,
  );
  stall = held;
  await fireEvent.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  await waitFor(() => {
    expect(held.stalled).toBeGreaterThan(0);
  });
  expect(mocks.offerSas).not.toHaveBeenCalled();
  return {
    release: () => {
      held.release();
    },
  };
}

test("a SAS add sends the name from the press, not one edited during the probe", async () => {
  mocks.offerSas.mockReturnValue(new Promise(() => {}));
  const probe = await pressSasDuringProbe({ name: "押した時の名前", basis: "" });
  await fireEvent.input(screen.getByLabelText("名前"), { target: { value: "あとの名前" } });
  probe.release();
  await waitFor(() => {
    expect(mocks.offerSas).toHaveBeenCalledTimes(1);
  });
  expect(mocks.offerSas.mock.calls[0]?.[2]).toBe("押した時の名前");
});

test("a SAS add with a blank name stays 新しい端末 when a name is typed during the probe", async () => {
  mocks.offerSas.mockReturnValue(new Promise(() => {}));
  const probe = await pressSasDuringProbe({ name: "", basis: "" });
  await fireEvent.input(screen.getByLabelText("名前"), { target: { value: "あとの名前" } });
  probe.release();
  await waitFor(() => {
    expect(mocks.offerSas).toHaveBeenCalledTimes(1);
  });
  expect(mocks.offerSas.mock.calls[0]?.[2]).toBe("新しい端末");
});

test("a log basis typed during the SAS probe is not checked for the press", async () => {
  mocks.offerSas.mockReturnValue(new Promise(() => {}));
  const probe = await pressSasDuringProbe({ name: "", basis: "" });
  // Not a valid basis: read after the probe, it would fail the attempt before `offerSas`.
  await fireEvent.input(screen.getByLabelText("停止した端末の診断に出る照合情報"), {
    target: { value: "not-a-basis" },
  });
  probe.release();
  await waitFor(() => {
    expect(mocks.offerSas).toHaveBeenCalledTimes(1);
  });
});

test("a log basis present at the press is still checked when it is cleared during the SAS probe", async () => {
  mocks.offerSas.mockReturnValue(new Promise(() => {}));
  const probe = await pressSasDuringProbe({ name: "", basis: VALID_BASIS });
  await fireEvent.input(screen.getByLabelText("停止した端末の診断に出る照合情報"), {
    target: { value: "" },
  });
  probe.release();
  // The check ran (this account is not the basis's account, so it fails): the SAS is never offered.
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 800);
  });
  expect(mocks.offerSas).not.toHaveBeenCalled();
});

// oxlint-disable eslint/max-lines-per-function -- each case walks one stalled add on the real page
// B1 (t477 Q1, t478): an add from 「端末」 never waits forever with no text when the main database is stalled.
// The database is a real fake-indexeddb connection; `holdReadwrites` models a frozen client that holds a readwrite.
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { RegistrationBusy, type Connection } from "../../lib/storage/index.ts";
import { DB_NAME } from "../../lib/storage/schema.ts";
import {
  freshFactory,
  holdReadwrites,
  tab,
  type TransactionStall,
} from "../../lib/storage/test-support.ts";
import { installDialogShim } from "../../lib/ui/components/dialog-test-support.ts";
import {
  ADD_PREPARING_UNCONFIRMED_NOTICE,
  ADD_PREPARING_WATCHDOG_MS,
  KIT_PREPARING_GUARD,
  KIT_WAITING_NOTICE,
} from "../../lib/ui/device-sheets.ts";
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
  state: "active" as const,
  created_at: 0,
  kit_generation: 1,
  revocation_at: 0,
  pairs: [],
};

vi.mock("../../lib/ui/app.svelte.ts", () => ({
  app: {
    phase: "ready",
    account: {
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
    settleKit: mocks.settle,
  },
}));
vi.mock("../../lib/account/index.ts", () => ({
  cancelRevocation: vi.fn<() => Promise<void>>(),
  cancelTransfer: vi.fn<() => Promise<void>>(),
  revokeDevice: vi.fn<() => Promise<void>>(),
  pairingInvite: () => ({ device_key: "11".repeat(32) }),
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
    expect(await screen.findByText(READ_STALLED_NOTICE, {}, { timeout: 4000 })).toBeTruthy();
    expect(Date.now() - started).toBeLessThan(3500);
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
    target: { value: "ab".repeat(16) },
  });
  await fireEvent.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  expect(await screen.findByText(READ_STALLED_NOTICE, {}, { timeout: 4000 })).toBeTruthy();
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
  expect(await screen.findByText(/RegistrationBusy/u)).toBeTruthy();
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
  expect(await screen.findByText(/RegistrationBusy/u)).toBeTruthy();
  expect(screen.queryByText(ADD_PREPARING_UNCONFIRMED_NOTICE)).toBeNull();
});

test("QR 「追加を中止」 still stops a preparing add, and the bound does not fire afterwards", async () => {
  fakeWatchdog();
  mocks.addDevice.mockImplementation(
    (...args: unknown[]) =>
      new Promise((_resolve, reject) => {
        const signal = args.find((arg): arg is AbortSignal => arg instanceof AbortSignal);
        signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "AbortError"));
        });
      }),
  );
  await press("browser");
  await preparing();
  await fireEvent.click(await screen.findByRole("button", { name: "追加を中止" }));
  await fireEvent.click(await screen.findByRole("button", { name: "中止して閉じる" }));
  await vi.advanceTimersByTimeAsync(ADD_PREPARING_WATCHDOG_MS);
  expect(
    await screen.findByText(
      "追加の待機を終了しました。やり直すときは新しい端末で招待コードを作ってください。",
    ),
  ).toBeTruthy();
  expect(screen.queryByText(ADD_PREPARING_UNCONFIRMED_NOTICE)).toBeNull();
});

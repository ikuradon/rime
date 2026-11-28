/* oxlint-disable typescript/no-unsafe-type-assertion, eslint/max-lines-per-function -- 偽の device-flow で画面を動かす */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { shownEmoji } from "../../lib/pairing/emoji.ts";
import type { SasView } from "../../lib/pairing/sas-driver.ts";
import { PairingLockError } from "../../lib/pairing/lock.ts";

const SID = "0123456789abcdef0123456789abcdef";
const mocks = vi.hoisted(() => ({
  startJoining: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  pollJoining: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  startSasJoining: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  abandonJoining: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
  sasRecipient: vi.fn<(...args: unknown[]) => unknown>(),
  releaseRetained: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
}));

class FakeBroadcast {
  addEventListener(): void {}
  close(): void {}
}

vi.mock("$app/paths", () => ({
  resolve: (path: string) => path,
  asset: (path: string) => `/${path}`,
}));
vi.mock("../../lib/ui/app.svelte.ts", () => ({
  app: { phase: "none", rt: {}, boot: { kind: "none" }, adopt: vi.fn<() => Promise<void>>() },
}));
vi.mock("../../lib/ui/device-flow.ts", () => ({
  startJoining: (...args: unknown[]) => mocks.startJoining(...args),
  pollJoining: (...args: unknown[]) => mocks.pollJoining(...args),
  startSasJoining: (...args: unknown[]) => mocks.startSasJoining(...args),
  abandonJoining: (...args: unknown[]) => mocks.abandonJoining(...args),
  sasRecipient: (...args: unknown[]) => mocks.sasRecipient(...args),
  releaseRetained: (...args: unknown[]) => mocks.releaseRetained(...args),
}));

const { default: Page } = await import("./+page.svelte");

beforeEach(() => {
  vi.stubGlobal("BroadcastChannel", FakeBroadcast);
  mocks.pollJoining.mockResolvedValue(null);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function sasJoining(initial: SasView) {
  const driver = {
    confirm: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    reject: vi.fn<() => void>(),
    stop: vi.fn<() => void>(),
    remainingMs: () => 600_000,
    result: () => new Promise<never>(() => {}),
  };
  const trial = { close: vi.fn<(reason: string) => Promise<void>>(() => Promise.resolve()) };
  mocks.startSasJoining.mockImplementation((_rt, onView) => {
    (onView as (view: SasView) => void)(initial);
    return Promise.resolve({ trial, driver, key: { publicKey: "aa".repeat(32) }, pin: undefined });
  });
  return { driver, trial };
}

const waiting: SasView = { phase: "waiting", sid: SID, emoji: undefined, reason: undefined };

test("the start screen offers both ways, and SAS shows the sid to copy", async () => {
  sasJoining(waiting);
  render(Page);
  expect(screen.getByRole("button", { name: "招待コードを作る" })).toBeTruthy();
  await fireEvent.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  const box = await screen.findByLabelText<HTMLTextAreaElement>("照合コード");
  expect(box.value).toBe(SID);
  // nothing on the QR side was started, and no invite secret exists on screen
  expect(mocks.startJoining).not.toHaveBeenCalled();
  expect(screen.queryByLabelText("招待コード")).toBeNull();
});

test("seven emoji are shown with numbers and names; 'different' ends it", async () => {
  const { driver } = sasJoining({
    phase: "comparing",
    sid: SID,
    emoji: shownEmoji(Uint8Array.from([1, 2, 3, 4, 5, 6, 7])),
    reason: undefined,
  });
  render(Page);
  await fireEvent.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  const items = (await screen.findByRole("list", { name: /1番目 猫（Cat）/u })).querySelectorAll(
    "li",
  );
  expect(items).toHaveLength(7);
  expect(items[6]?.textContent).toContain("7番目・7");
  await fireEvent.click(screen.getByRole("button", { name: "違う・中止" }));
  expect(driver.reject).toHaveBeenCalledTimes(1);
  expect(driver.confirm).not.toHaveBeenCalled();
});

test("switching to QR closes the SAS generation first and then starts the QR attempt", async () => {
  const { trial } = sasJoining(waiting);
  const order: string[] = [];
  mocks.abandonJoining.mockImplementation(() => {
    order.push("abandon");
    return Promise.resolve();
  });
  mocks.startJoining.mockImplementation(() => {
    order.push("qr");
    return Promise.resolve({
      attempt: { free: vi.fn<() => void>(), expireInvite: vi.fn<() => void>(), key: {} },
      invite: "rime-pair:x",
      inviteUntil: Date.now() + 600_000,
    });
  });
  render(Page);
  await fireEvent.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  await fireEvent.click(await screen.findByRole("button", { name: /QR で追加してもらう/u }));
  await waitFor(() => {
    expect(order).toEqual(["abandon", "qr"]);
  });
  expect(mocks.abandonJoining).toHaveBeenCalledWith(
    expect.anything(),
    trial,
    expect.anything(),
    "switch",
  );
});

test("another tab already adding a device is explained, and no SAS view appears", async () => {
  mocks.startSasJoining.mockRejectedValue(new PairingLockError("busy"));
  render(Page);
  await fireEvent.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "別のタブで端末を追加しています",
  );
  expect(screen.queryByLabelText("照合コード")).toBeNull();
});

test("an ended attempt shows its reason and can be started again", async () => {
  sasJoining({ phase: "aborted", sid: SID, emoji: undefined, reason: "peer-cancelled" });
  render(Page);
  await fireEvent.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  expect((await screen.findByRole("alert")).textContent).toContain("相手の端末で中止されました");
  expect(screen.getByRole("button", { name: "もう一度やり直す" })).toBeTruthy();
});

test("H3: leaving the page while the SAS start is pending closes what the start returns", async () => {
  const gate = Promise.withResolvers<unknown>();
  mocks.startSasJoining.mockImplementation(() => gate.promise);
  const view = render(Page);
  await fireEvent.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  await waitFor(() => {
    expect(mocks.startSasJoining).toHaveBeenCalled();
  });
  view.unmount();
  const trial = { close: vi.fn<(reason: string) => Promise<void>>(() => Promise.resolve()) };
  const key = { publicKey: "aa".repeat(32) };
  gate.resolve({
    trial,
    driver: { stop: vi.fn<() => void>(), result: () => new Promise<never>(() => {}) },
    key,
    pin: undefined,
  });
  await waitFor(() => {
    expect(mocks.abandonJoining).toHaveBeenCalledWith(expect.anything(), trial, key, "page-closed");
  });
});

test("R1: a registration deadline closes the attempt even while a poll never returns", async () => {
  const { driver, trial } = sasJoining(waiting);
  let over = false;
  const outcome = { ok: true, handle: {}, enrollment: { expired: () => over } };
  driver.result = () => Promise.resolve(outcome) as never;
  mocks.sasRecipient.mockReturnValue({
    free: vi.fn<() => void>(),
    key: { publicKey: "aa".repeat(32) },
  });
  // the request hangs: the poll loop never gets to look at a clock
  mocks.pollJoining.mockImplementation(() => new Promise<never>(() => undefined));
  render(Page);
  await fireEvent.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  await waitFor(() => {
    expect(mocks.pollJoining).toHaveBeenCalled();
  });
  over = true;
  await waitFor(
    () => {
      expect(mocks.abandonJoining).toHaveBeenCalledWith(
        expect.anything(),
        trial,
        expect.anything(),
        "expired",
      );
    },
    { timeout: 4000 },
  );
  expect((await screen.findByRole("alert")).textContent).toContain("時間内に");
});

test("R2: a retained-A failure that arrives after a switch does not touch the new attempt", async () => {
  const first = sasJoining(waiting);
  const outcome = { ok: true, handle: {}, enrollment: { expired: () => false } };
  first.driver.result = () => Promise.resolve(outcome) as never;
  mocks.sasRecipient.mockReturnValue({
    free: vi.fn<() => void>(),
    key: { publicKey: "aa".repeat(32) },
  });
  const late = Promise.withResolvers<never>();
  mocks.pollJoining.mockImplementation(() => late.promise);
  render(Page);
  await fireEvent.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  await waitFor(() => {
    expect(mocks.pollJoining).toHaveBeenCalledTimes(1);
  });
  // the user cancels (and starts again) while the old poll still waits
  await fireEvent.click(await screen.findByRole("button", { name: "中止する" }));
  await waitFor(() => {
    expect(mocks.abandonJoining).toHaveBeenCalledWith(
      expect.anything(),
      first.trial,
      expect.anything(),
      "cancelled",
    );
  });
  const { RetainedLost } = await import("../../lib/account/recipient.ts");
  late.reject(new RetainedLost());
  await new Promise<void>((done) => {
    setTimeout(done, 100);
  });
  expect(mocks.releaseRetained).not.toHaveBeenCalled();
  expect(screen.queryByRole("alert")).toBeNull();
});

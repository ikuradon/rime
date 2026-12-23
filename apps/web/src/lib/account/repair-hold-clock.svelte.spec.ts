// oxlint-disable vitest/require-mock-type-parameters, eslint/max-lines-per-function, typescript/no-unsafe-type-assertion, max-classes-per-file, vitest/no-conditional-in-test, vitest/no-conditional-expect -- The fake kit and recovery modules keep only the calls the screens use; the two round changes share one case body.
// F9 R-b 追補（t378-2 の中）: L129 の 30 分は、新しく確認した回を起点にする。回が変わったら前の回の 30 分を持ち越さず、
// 503 と件数の状態が続いて同じ未確認の状態を再確認した場合だけ計測を続ける。N は、キットの知らせだけでは失効の
// 通知を照合した文を出さず、確かめた事実だけを言う（L73）。
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { DeviceList, LogRepairRound } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import {
  REPAIR_OVERDUE,
  REPAIR_OVERDUE_MS,
  repairCancelledByKit,
  repairInProgress,
  repairOccupied,
} from "../ui/repair-text.ts";
import type { RepairBegin, RepairFound, RepairKit } from "./repair-kit.ts";
import type * as RepairKitModule from "./repair-kit.ts";

const mocks = vi.hoisted(() => ({
  recoveryOpen: vi.fn(),
  repairOpen: vi.fn(),
  targetCount: vi.fn(),
}));

vi.mock("./recovery-runtime.ts", () => ({
  get kitOrigin() {
    return globalThis.location.origin;
  },
  webOrigin: "https://web.example",
  apiOrigin: "https://api.example",
  storageBlockedMessage: "blocked",
  loadKitWasm: () => Promise.resolve({}),
  recoveryError: (cause: unknown) => (cause instanceof ApiFailure ? cause.code : "error"),
}));
vi.mock("./recovery-kit.ts", () => ({
  RecoveryKit: { open: mocks.recoveryOpen },
  BrowserSlotsFull: class BrowserSlotsFull extends Error {},
  activateReplacementKit: vi.fn(),
}));
vi.mock("./repair-kit.ts", async (original) => ({
  ...(await original<typeof RepairKitModule>()),
  RepairKit: { open: mocks.repairOpen },
  repairTargetCount: mocks.targetCount,
}));
vi.mock("../storage/index.ts", async (original) => ({
  ...(await original<object>()),
  Connection: class Connection {
    close() {}
  },
}));

const { default: Repair } = await import("../../../../kit/src/routes/Repair.svelte");
const { default: KitPage } = await import("../../../../kit/src/routes/+page.svelte");

const NOW = 1_800_000_000;

function roundOf(id: string, generation: number, expires: number): LogRepairRound {
  return {
    store: "01".repeat(32),
    account_id: "02".repeat(32),
    repair_id: id.repeat(32),
    generation,
    expires_at: expires,
    range: {
      rules_id: "04".repeat(32),
      previous: { seq: 4, hash: "05".repeat(32) },
      failed: { seq: 5, hash: "06".repeat(32) },
      head: { seq: 6, hash: "07".repeat(32) },
    },
    registration_version: 3,
  };
}

const heldA: RepairFound = {
  round: roundOf("0a", 2, NOW - 60),
  targetCount: 2,
  outside: true,
  mine: false,
  held: true,
};

function fakeKit(begin: RepairBegin, discover: () => Promise<RepairFound>) {
  const list: DeviceList = {
    account_id: "02".repeat(32),
    user_key: "08".repeat(32),
    signer_key: "09".repeat(32),
    devices: [],
  };
  const kit = {
    key: "a1".repeat(32),
    diagnosis: { failed: heldA.round.range.failed, previous: { head: heldA.round.range.previous } },
    expiredKits: [] as string[],
    now: () => NOW,
    list: vi.fn(() => Promise.resolve(list)),
    begin: vi.fn(() => Promise.resolve(begin)),
    discover: vi.fn(discover),
    cancel: vi.fn(() => Promise.resolve()),
    canRestart: vi.fn(() => Promise.resolve(false)),
    cancelOwnRevocation: vi.fn(() => Promise.resolve()),
    free: vi.fn(),
  };
  return { kit, typed: kit as unknown as RepairKit };
}

async function settle() {
  for (let round = 0; round < 8; round += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each turn lets the next promise settle
    await tick();
  }
}

beforeEach(() => {
  // jsdom has no scrolling.
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});

for (const next of [
  { label: "another held round", found: { ...heldA, round: roundOf("0b", 3, NOW - 30) } },
  {
    label: "a normal round",
    found: { ...heldA, round: roundOf("0c", 3, NOW + 1800), held: false },
  },
]) {
  test(`the 30 minutes of a held round are not carried over to ${next.label}`, async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "performance"] });
    const { kit, typed } = fakeKit({ kind: "other", ...heldA }, () => Promise.resolve(next.found));
    render(Repair, { kit: typed });
    await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
    await settle();
    vi.advanceTimersByTime(REPAIR_OVERDUE_MS + 1000);
    await settle();
    expect(screen.getByText(REPAIR_OVERDUE)).toBeTruthy();
    // 中止の直前の照会で、別の回が返った（送らない）。新しく確認した回を起点にする。
    await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
    await settle();
    expect(kit.cancel).not.toHaveBeenCalled();
    expect(
      screen.getByText(
        next.found.held ? repairInProgress(next.found.targetCount) : repairOccupied(2),
      ),
    ).toBeTruthy();
    expect(screen.queryByText(REPAIR_OVERDUE)).toBeNull();
    if (next.found.held) {
      vi.advanceTimersByTime(REPAIR_OVERDUE_MS + 1000);
      await settle();
      expect(screen.getByText(REPAIR_OVERDUE)).toBeTruthy();
    }
  });
}

test("the 503 state's 30 minutes are not carried to a held round found after the state changed", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "performance"] });
  const { typed } = fakeKit({ kind: "other", ...heldA }, () => Promise.resolve(heldA));
  mocks.recoveryOpen.mockRejectedValueOnce(new ApiFailure("unavailable"));
  mocks.targetCount.mockResolvedValue(2);
  render(KitPage);
  const input = screen.getByLabelText<HTMLInputElement>("復旧キットのファイル");
  const file = new File([Uint8Array.of(1, 2, 3)], "kit.rime");
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  await fireEvent.change(input);
  await vi.waitFor(() => {
    expect(screen.getByText(repairInProgress(2))).toBeTruthy();
  });
  vi.advanceTimersByTime(REPAIR_OVERDUE_MS + 1000);
  await settle();
  expect(screen.getByText(REPAIR_OVERDUE)).toBeTruthy();
  // 再確認すると 503 ではなくなり、診断できた（同じ未確認の状態は続いていない）。
  mocks.recoveryOpen.mockRejectedValueOnce(new Error("unreadable"));
  mocks.repairOpen.mockResolvedValueOnce({ kind: "failed", kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "もう一度確認する" }));
  await vi.waitFor(() => {
    expect(screen.getByRole("button", { name: "復旧を始める" })).toBeTruthy();
  });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await settle();
  expect(screen.getByText(repairInProgress(2))).toBeTruthy();
  // 保留の回は、この時に初めて確認した。前の 503 の 30 分は持ち越さない。
  expect(screen.queryByText(REPAIR_OVERDUE)).toBeNull();
});

test("the 503 state confirmed again keeps its 30 minutes", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "performance"] });
  mocks.recoveryOpen.mockRejectedValue(new ApiFailure("unavailable"));
  mocks.targetCount.mockResolvedValue(2);
  render(KitPage);
  const input = screen.getByLabelText<HTMLInputElement>("復旧キットのファイル");
  Object.defineProperty(input, "files", {
    value: [new File([Uint8Array.of(1, 2, 3)], "kit.rime")],
    configurable: true,
  });
  await fireEvent.change(input);
  await vi.waitFor(() => {
    expect(screen.getByText(repairInProgress(2))).toBeTruthy();
  });
  vi.advanceTimersByTime(REPAIR_OVERDUE_MS - 60_000);
  await settle();
  await fireEvent.click(screen.getByRole("button", { name: "もう一度確認する" }));
  await vi.waitFor(() => {
    expect(screen.getByRole("button", { name: "もう一度確認する" })).toBeTruthy();
  });
  expect(screen.queryByText(REPAIR_OVERDUE)).toBeNull();
  vi.advanceTimersByTime(61_000);
  await settle();
  expect(screen.getByText(REPAIR_OVERDUE)).toBeTruthy();
});

test("N says only what it checked when the kit reports the cancellation", () => {
  const revocation =
    "このブラウザはこの復旧では使えなくなりました。復旧をやり直す場合は、有効なキットから始めてください。";
  for (const retired of [true, false]) {
    const text = repairCancelledByKit(retired);
    expect(text).not.toBe(revocation);
    expect(text).not.toContain("使えなくなりました");
    expect(text).toContain("キットの画面から、この復旧を中止したと知らせがありました。");
  }
  expect(repairCancelledByKit(true)).toContain("片付けました");
  expect(repairCancelledByKit(false)).toContain("片付けられませんでした");
});

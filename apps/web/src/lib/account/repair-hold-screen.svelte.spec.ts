// oxlint-disable vitest/require-mock-type-parameters, eslint/max-lines-per-function, vitest/no-conditional-in-test -- The fake kit keeps the screen's call types; a switchable refusal is fixture setup.
// F9 R-b 追補（t377）: キットの画面の L129 の行（docs/i6-log-repair.md「共通: 利用者に見えるもの」）。
// (1) ログの読取りが 503 で一覧の件数だけを照合できたキットは、初めて観測してから 30 分で中止の導線を出す。
//     保留中に回を照会できれば中止でき、受付と拒否の文は表のとおり。資格を照合できた場合だけ再開を案内する。
// (2) 同じ回で N の保存を確定できなかった K は、回を中止して新しい回から始め直す。
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { DeviceList, LogRepairRound } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import {
  REPAIR_CANCEL_REFUSED,
  REPAIR_CANCELLED,
  REPAIR_CANCELLED_RESTART,
  REPAIR_ENDED,
  REPAIR_OVERDUE,
  REPAIR_OVERDUE_MS,
  REPAIR_REVOKED,
  repairInProgress,
  repairOccupied,
} from "../ui/repair-text.ts";
import type { RepairBegin, RepairKit } from "./repair-kit.ts";
import type * as RepairFlow from "./repair-flow.ts";

vi.mock("./recovery-runtime.ts", () => ({
  webOrigin: "https://web.example",
  recoveryError: (cause: unknown) => (cause instanceof ApiFailure ? cause.code : "error"),
}));

const flow = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("./repair-flow.ts", async (original) => ({
  ...(await original<typeof RepairFlow>()),
  sendRepair: flow.send,
}));

const { RepairActivationConflict } = await import("./repair-flow.ts");
const { default: Repair } = await import("../../../../kit/src/routes/Repair.svelte");
const { default: RepairPending } = await import("../../../../kit/src/routes/RepairPending.svelte");

const NOW = 1_800_000_000;
const KEY = "a1".repeat(32);

function roundUntil(expires: number): LogRepairRound {
  return {
    store: "01".repeat(32),
    account_id: "02".repeat(32),
    repair_id: "03".repeat(32),
    generation: 2,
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

const list: DeviceList = {
  account_id: "02".repeat(32),
  user_key: "08".repeat(32),
  signer_key: "09".repeat(32),
  devices: [],
};

function fakeKit(
  options: {
    begin?: () => Promise<RepairBegin>;
    cancel?: () => Promise<void>;
    canRestart?: boolean;
  } = {},
) {
  const round = roundUntil(NOW + 1800);
  const kit = {
    key: KEY,
    diagnosis: { failed: round.range.failed, previous: { head: round.range.previous } },
    expiredKits: [] as string[],
    now: () => NOW,
    list: vi.fn(() => Promise.resolve(list)),
    begin: vi.fn(options.begin ?? (() => Promise.reject(new Error("unused")))),
    targets: vi.fn(() => []),
    revoke: vi.fn(() => Promise.resolve()),
    cancel: vi.fn(options.cancel ?? (() => Promise.resolve())),
    canRestart: vi.fn(() => Promise.resolve(options.canRestart ?? true)),
    discover: vi.fn(() =>
      Promise.resolve({ round: roundUntil(NOW - 60), targetCount: 2, outside: true }),
    ),
    cancelOwnRevocation: vi.fn(() => Promise.resolve()),
    free: vi.fn(),
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the screen uses only these members
  return { kit, typed: kit as unknown as RepairKit };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

test("(1) a held round past its fixed deadline stays cancellable, measures 30 minutes and uses the L129 texts", async () => {
  const held = roundUntil(NOW - 60);
  const { kit, typed } = fakeKit({
    begin: () => Promise.resolve({ kind: "other", round: held, targetCount: 2, outside: true }),
  });
  render(Repair, { kit: typed, since: performance.now() - REPAIR_OVERDUE_MS });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  // 期限の後も示される回は、確定を確かめられない（残り時間でなく L129 の文）。
  expect(await screen.findByText(repairInProgress(2))).toBeTruthy();
  expect(screen.queryByText(repairOccupied(2))).toBeNull();
  expect(screen.getByText(REPAIR_OVERDUE)).toBeTruthy();
  const cancel = screen.getByRole<HTMLButtonElement>("button", { name: "この復旧を中止する" });
  expect(cancel.disabled).toBe(false);
  await fireEvent.click(cancel);
  expect(await screen.findByText(REPAIR_CANCELLED)).toBeTruthy();
  expect(kit.cancel).toHaveBeenCalledWith(held);
  expect(kit.canRestart).toHaveBeenCalledWith(true);
  expect(screen.getByText(REPAIR_CANCELLED_RESTART)).toBeTruthy();
  expect(screen.getByRole("button", { name: "このキットで復旧を始める" })).toBeTruthy();
  expect(screen.queryByText(REPAIR_ENDED)).toBeNull();
});

test("(1) a refused cancellation says so without guessing, and an unverified kit is not invited to restart", async () => {
  const held = roundUntil(NOW - 60);
  let refuse = true;
  const { typed } = fakeKit({
    begin: () => Promise.resolve({ kind: "other", round: held, targetCount: 2, outside: false }),
    cancel: () => (refuse ? Promise.reject(new ApiFailure("forbidden")) : Promise.resolve()),
    canRestart: false,
  });
  render(Repair, { kit: typed, since: performance.now() });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await screen.findByText(repairInProgress(2));
  // この端末が観測してから 30 分に満たない。
  expect(screen.queryByText(REPAIR_OVERDUE)).toBeNull();
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  expect(await screen.findByText(REPAIR_CANCEL_REFUSED)).toBeTruthy();
  expect(screen.queryByText("forbidden")).toBeNull();
  refuse = false;
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  expect(await screen.findByText(REPAIR_CANCELLED)).toBeTruthy();
  expect(screen.queryByText(REPAIR_CANCELLED_RESTART)).toBeNull();
  expect(screen.queryByRole("button", { name: "このキットで復旧を始める" })).toBeNull();
});

test("(1) a kit that only read the count waits 30 minutes before offering the cancellation", async () => {
  const { kit, typed } = fakeKit();
  const open = vi.fn(() => Promise.resolve(typed));
  const onrestart = vi.fn();
  const view = render(RepairPending, {
    count: 3,
    since: performance.now(),
    open,
    onrecheck: vi.fn(),
    onrestart,
  });
  expect(screen.getByText(repairInProgress(3))).toBeTruthy();
  expect(screen.queryByRole("button", { name: "この復旧を中止する" })).toBeNull();
  expect(screen.getByRole("button", { name: "もう一度確認する" })).toBeTruthy();
  view.unmount();

  render(RepairPending, {
    count: 3,
    since: performance.now() - REPAIR_OVERDUE_MS,
    open,
    onrecheck: vi.fn(),
    onrestart,
  });
  expect(screen.getByText(REPAIR_OVERDUE)).toBeTruthy();
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  expect(await screen.findByText(REPAIR_CANCELLED)).toBeTruthy();
  expect(kit.discover).toHaveBeenCalledOnce();
  expect(kit.cancel).toHaveBeenCalledWith(roundUntil(NOW - 60));
  expect(screen.getByText(REPAIR_CANCELLED_RESTART)).toBeTruthy();
  await fireEvent.click(screen.getByRole("button", { name: "このキットで復旧を始める" }));
  expect(onrestart).toHaveBeenCalledWith(typed);
});

test("(1) a cancellation that cannot reach the round is refused with the L129 text", async () => {
  const { kit, typed } = fakeKit();
  kit.discover.mockRejectedValue(new ApiFailure("unavailable"));
  render(RepairPending, {
    count: 1,
    since: performance.now() - REPAIR_OVERDUE_MS,
    open: () => Promise.resolve(typed),
    onrecheck: vi.fn(),
    onrestart: vi.fn(),
  });
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  expect(await screen.findByText(REPAIR_CANCEL_REFUSED)).toBeTruthy();
  expect(kit.cancel).not.toHaveBeenCalled();
  expect(kit.free).toHaveBeenCalledOnce();
  expect(screen.queryByText(REPAIR_CANCELLED)).toBeNull();
});

test("(2) a round that cannot finish N's activation is cancelled and restarted from a new round", async () => {
  const round = roundUntil(NOW + 1800);
  const { kit, typed } = fakeKit({
    begin: () =>
      Promise.resolve({ kind: "own", round, targetCount: 1, expiredKits: [], storedRevoke: true }),
  });
  vi.stubGlobal("open", () => ({ closed: false, postMessage: vi.fn() }));
  flow.send.mockRejectedValue(new RepairActivationConflict());
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await fireEvent.click(await screen.findByRole("button", { name: "前の失効の要求を照合する" }));
  await screen.findByText(REPAIR_REVOKED);
  await fireEvent.click(screen.getByRole("button", { name: "新しいブラウザで続ける" }));
  expect(await screen.findByText(REPAIR_CANCELLED)).toBeTruthy();
  expect(kit.cancel).toHaveBeenCalledWith(round);
  expect(kit.canRestart).toHaveBeenCalledWith(true);
  const again = screen.getByRole<HTMLButtonElement>("button", { name: "このキットで復旧を始める" });
  await vi.waitFor(() => {
    expect(again.disabled).toBe(false);
  });
  await fireEvent.click(again);
  await vi.waitFor(() => {
    expect(kit.begin).toHaveBeenCalledTimes(2);
  });
});

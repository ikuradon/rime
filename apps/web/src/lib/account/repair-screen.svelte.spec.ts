// oxlint-disable vitest/require-mock-type-parameters, vitest/no-conditional-in-test, vitest/require-to-throw-message -- The fake kit's members keep the screen's call types; defaults are fixture setup.
// F9 R-b のキットの画面（apps/kit の Repair.svelte）。L73 の文と、同意の前に失効へ進めないこと、
// 照会した別の回の中止、キット自身が対象のときの表示を確かめる。
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { DeviceList, LogRepairRound } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import { RepairUnavailable } from "../sync/repair-diagnosis.ts";
import {
  REPAIR_CONFIRM_FINAL,
  REPAIR_CONFIRM_SELF,
  REPAIR_CONFIRM_TARGETS,
  REPAIR_ENDED,
  REPAIR_KIT_TARGET,
  REPAIR_OWNER_NOTICE,
  REPAIR_REVOKE_STORED,
  REPAIR_REVOKE_UNKNOWN,
  REPAIR_REVOKED,
  REPAIR_UNUSABLE,
  repairOccupied,
  repairReservation,
} from "../ui/repair-text.ts";
import type { RepairBegin, RepairKit, RepairTarget } from "./repair-kit.ts";

vi.mock("./recovery-runtime.ts", () => ({
  webOrigin: "https://web.example",
  recoveryError: (cause: unknown) => (cause instanceof ApiFailure ? cause.code : "error"),
}));

const { default: Repair } = await import("../../../../kit/src/routes/Repair.svelte");

const NOW = 1_800_000_000;
const KEY = "a1".repeat(32);
const round = {
  store: "01".repeat(32),
  account_id: "02".repeat(32),
  repair_id: "03".repeat(32),
  generation: 1,
  expires_at: NOW + 1800,
  range: {
    rules_id: "04".repeat(32),
    previous: { seq: 4, hash: "05".repeat(32) },
    failed: { seq: 5, hash: "06".repeat(32) },
    head: { seq: 6, hash: "07".repeat(32) },
  },
  registration_version: 3,
} satisfies LogRepairRound;

function list(pending = false): DeviceList {
  return {
    account_id: round.account_id,
    user_key: "08".repeat(32),
    signer_key: "09".repeat(32),
    devices: [
      {
        device_key: KEY,
        name: "Kit",
        kind: "recovery_kit",
        state: pending ? "revocation_pending" : "active",
        created_at: NOW - 100,
        ...(pending ? { revocation_at: NOW + 3600 } : {}),
        pairs: [],
      },
    ],
  };
}

const targets: RepairTarget[] = [
  { key: "b1".repeat(32), name: "Laptop", kind: "browser", reason: "author" },
  { key: "b2".repeat(32), name: "", kind: "recovery_kit", reason: "descendant" },
];

function fakeKit(
  overrides: Partial<{
    begin: () => Promise<RepairBegin>;
    revoke: () => Promise<void>;
    pending: boolean;
  }> = {},
) {
  const kit = {
    key: KEY,
    diagnosis: { failed: round.range.failed, previous: { head: round.range.previous } },
    expiredKits: [] as string[],
    now: () => NOW,
    list: vi.fn(() => Promise.resolve(list(overrides.pending))),
    begin: vi.fn(
      overrides.begin ??
        (() =>
          Promise.resolve({
            kind: "own",
            round,
            targetCount: 2,
            expiredKits: [],
            storedRevoke: false,
          } as RepairBegin)),
    ),
    targets: vi.fn(() => targets),
    revoke: vi.fn(overrides.revoke ?? (() => Promise.resolve())),
    cancel: vi.fn(() => Promise.resolve()),
    // 送る直前の照会（同じ回、保留でない）。
    discover: vi.fn(() =>
      Promise.resolve({ round, targetCount: 3, outside: true, held: false, mine: false }),
    ),
    cancelOwnRevocation: vi.fn(() => Promise.resolve()),
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the screen uses only these members
  return { kit, typed: kit as unknown as RepairKit };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test("the kit lists S and D with their reasons and revokes only after both confirmations", async () => {
  const { kit, typed } = fakeKit({ pending: true });
  render(Repair, { kit: typed });
  expect(screen.getByText(REPAIR_OWNER_NOTICE)).toBeTruthy();
  expect(await screen.findByText(repairReservation(NOW + 3600))).toBeTruthy();
  await fireEvent.click(screen.getByRole("button", { name: "失効の予約を取り消す" }));
  expect(kit.cancelOwnRevocation).toHaveBeenCalledOnce();
  const begin = screen.getByRole<HTMLButtonElement>("button", { name: "復旧を始める" });
  await vi.waitFor(() => {
    expect(begin.disabled).toBe(false);
  });

  await fireEvent.click(begin);
  expect(await screen.findByText(REPAIR_CONFIRM_TARGETS)).toBeTruthy();
  const authors = screen.getByRole("list", { name: "範囲で書込み・委任" });
  const added = screen.getByRole("list", { name: "範囲内に追加" });
  expect(authors.textContent).toContain("Laptop");
  expect(authors.textContent).toContain("b1".repeat(32));
  expect(added.textContent).toContain("名前のない端末");
  expect(added.textContent).toContain("キット");
  const revoke = screen.getByRole<HTMLButtonElement>("button", {
    name: "一覧の端末とキットを失効させる",
  });
  expect(revoke.disabled).toBe(true);
  await fireEvent.click(screen.getByLabelText(REPAIR_CONFIRM_SELF));
  expect(revoke.disabled).toBe(true);
  await fireEvent.click(screen.getByLabelText(REPAIR_CONFIRM_FINAL));
  expect(revoke.disabled).toBe(false);
  await fireEvent.click(revoke);
  expect(await screen.findByText(REPAIR_REVOKED)).toBeTruthy();
  expect(kit.revoke).toHaveBeenCalledOnce();
  expect(screen.getByRole("button", { name: "新しいブラウザで続ける" })).toBeTruthy();
});

test("a lost revoke reply says the revocation is not yet confirmed", async () => {
  const { kit, typed } = fakeKit({
    revoke: () => Promise.reject(new ApiFailure("network")),
  });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await screen.findByText(REPAIR_CONFIRM_TARGETS);
  await fireEvent.click(screen.getByLabelText(REPAIR_CONFIRM_SELF));
  await fireEvent.click(screen.getByLabelText(REPAIR_CONFIRM_FINAL));
  await fireEvent.click(screen.getByRole("button", { name: "一覧の端末とキットを失効させる" }));
  expect(await screen.findByText(REPAIR_REVOKE_UNKNOWN)).toBeTruthy();
  expect(screen.queryByText(REPAIR_REVOKED)).toBeNull();
  expect(kit.revoke).toHaveBeenCalledOnce();
});

test("an eligible kit can cancel another kit's round and then begin its own", async () => {
  let other = true;
  const { kit, typed } = fakeKit({
    begin: () =>
      Promise.resolve(
        other
          ? { kind: "other", round, targetCount: 3, outside: true, held: false, mine: false }
          : { kind: "own", round, targetCount: 3, expiredKits: [], storedRevoke: false },
      ),
  });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  expect(await screen.findByText(repairOccupied(3))).toBeTruthy();
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  expect(await screen.findByText(REPAIR_ENDED)).toBeTruthy();
  expect(kit.cancel).toHaveBeenCalledWith(round, expect.any(String));
  other = false;
  await fireEvent.click(screen.getByRole("button", { name: "このキットで復旧を始める" }));
  expect(await screen.findByText(REPAIR_CONFIRM_TARGETS)).toBeTruthy();
});

test("a kit in T is told that this kit cannot be used, without claiming more", async () => {
  const { typed } = fakeKit({ begin: () => Promise.reject(new RepairUnavailable("kit")) });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  expect(await screen.findByText(REPAIR_UNUSABLE)).toBeTruthy();
  expect(screen.getByText(REPAIR_KIT_TARGET)).toBeTruthy();
  expect(screen.queryByText(REPAIR_REVOKED)).toBeNull();
});

test("a request stored for this round is confirmed without a new consent, and expired kits are named", async () => {
  const spare = "c9".repeat(32);
  const { kit, typed } = fakeKit({
    begin: () =>
      Promise.resolve({
        kind: "own",
        round,
        targetCount: 2,
        expiredKits: [spare],
        storedRevoke: true,
      } as RepairBegin),
  });
  kit.list.mockResolvedValue({
    ...list(),
    devices: [
      ...list().devices,
      {
        device_key: spare,
        name: "Spare kit",
        kind: "recovery_kit",
        state: "revoked",
        created_at: NOW - 50,
        revocation_at: NOW - 10,
        pairs: [],
      },
    ],
  });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  expect(await screen.findByText(REPAIR_REVOKE_STORED)).toBeTruthy();
  expect(screen.queryByLabelText(REPAIR_CONFIRM_SELF)).toBeNull();
  const expired = screen.getByRole("list", { name: "予約時刻を過ぎたキット" });
  expect(expired.textContent).toContain("Spare kit");
  expect(expired.textContent).toContain(spare);
  const confirm = screen.getByRole<HTMLButtonElement>("button", {
    name: "前の失効の要求を照合する",
  });
  expect(confirm.disabled).toBe(false);
  await fireEvent.click(confirm);
  expect(await screen.findByText(REPAIR_REVOKED)).toBeTruthy();
  expect(kit.revoke).toHaveBeenCalledOnce();
});

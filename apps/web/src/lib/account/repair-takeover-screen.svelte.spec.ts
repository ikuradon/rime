// oxlint-disable vitest/require-mock-type-parameters, eslint/max-lines-per-function, vitest/no-conditional-in-test -- The fake kit keeps the screen's call types; a switchable reply is fixture setup.
// F9 R-b 追補 4（t389、t374 の F3）: 別の適格なキットの原子的な交代（docs/i6-log-repair.md「別の根拠による中止・交代」）。
// 占有中の回の画面は、P の recoverer・有効・T の外のキットにだけ、旧い回の中止と新しい回の開始を一つの要求で出す。
// 送る直前の照会で、示した回（ID と世代）がなお通常の占有中と確かめ、照会が返した本文を `replace` にして送る。照会の
// 失敗・別の回・保留の回では送らない。結果が不明なら同じ本文と op_id で送り直す（L73）。旧い占有者の画面は取り返せない。
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { DeviceList, LogRepairRound } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import { RepairTakeoverDeclined } from "../sync/repair-control.ts";
import {
  REPAIR_CANCEL_REFUSED,
  REPAIR_CONFIRM_TARGETS,
  REPAIR_TAKEN_OVER,
  REPAIR_TAKEOVER_REFUSED,
  REPAIR_TAKEOVER_UNKNOWN,
  repairInProgress,
  repairOccupied,
} from "../ui/repair-text.ts";
import type { RepairBegin, RepairFound, RepairKit, RepairTakeover } from "./repair-kit.ts";

vi.mock("./recovery-runtime.ts", () => ({
  webOrigin: "https://web.example",
  recoveryError: (cause: unknown) => (cause instanceof ApiFailure ? cause.code : "error"),
}));

const { default: Repair } = await import("../../../../kit/src/routes/Repair.svelte");

const NOW = 1_800_000_000;
const KEY = "a1".repeat(32);
const TAKEOVER = "この回を中止して、このキットで復旧を始める";

function roundOf(id: string, generation: number, expires = NOW + 1200): LogRepairRound {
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

const occupied = roundOf("0a", 1);
const found: RepairFound = {
  round: occupied,
  targetCount: 2,
  outside: true,
  held: false,
  mine: false,
};
const next = roundOf("0b", 2, NOW + 1800);
const own: RepairBegin = {
  kind: "own",
  round: next,
  targetCount: 2,
  expiredKits: [],
  storedRevoke: false,
};

function list(state: "active" | "revoked" = "active"): DeviceList {
  return {
    account_id: occupied.account_id,
    user_key: "08".repeat(32),
    signer_key: "09".repeat(32),
    devices: [
      {
        device_key: KEY,
        name: "Kit",
        kind: "recovery_kit",
        state,
        created_at: NOW - 100,
        pairs: [],
      },
    ],
  };
}

function fakeKit(
  options: {
    shown?: RepairFound;
    discover?: () => Promise<RepairFound>;
    takeover?: (request: RepairTakeover) => Promise<RepairBegin>;
    list?: () => Promise<DeviceList>;
  } = {},
) {
  const kit = {
    key: KEY,
    diagnosis: { failed: occupied.range.failed, previous: { head: occupied.range.previous } },
    expiredKits: [] as string[],
    now: () => NOW,
    list: vi.fn(options.list ?? (() => Promise.resolve(list()))),
    begin: vi.fn(() =>
      Promise.resolve({ kind: "other", ...(options.shown ?? found) } as RepairBegin),
    ),
    targets: vi.fn(() => []),
    revoke: vi.fn(() => Promise.resolve()),
    cancel: vi.fn(() => Promise.resolve()),
    canRestart: vi.fn(() => Promise.resolve(true)),
    // 送る直前の照会。既定は、示した回と同じ回を通常の占有中として返す（本文は別の値: 期限が照会の時点のもの）。
    discover: vi.fn(
      options.discover ??
        (() => Promise.resolve({ ...found, round: { ...occupied, expires_at: NOW + 1100 } })),
    ),
    takeover: vi.fn(options.takeover ?? ((_request: RepairTakeover) => Promise.resolve(own))),
    cancelOwnRevocation: vi.fn(() => Promise.resolve()),
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the screen uses only these members
  return { kit, typed: kit as unknown as RepairKit };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function showOccupied(typed: RepairKit, count = 2) {
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  expect(await screen.findByText(repairOccupied(count))).toBeTruthy();
}

test("an eligible kit replaces another kit's ordinary round with one request bound to the queried body", async () => {
  const { kit, typed } = fakeKit();
  await showOccupied(typed);
  await fireEvent.click(await screen.findByRole("button", { name: TAKEOVER }));
  expect(await screen.findByText(REPAIR_TAKEN_OVER)).toBeTruthy();
  expect(screen.getByText(REPAIR_CONFIRM_TARGETS)).toBeTruthy();
  expect(kit.discover).toHaveBeenCalledOnce();
  // 照会が返した本文（期限が照会の時点のもの）を replace にして一度だけ送る。中止を別に送らない。
  expect(kit.takeover).toHaveBeenCalledOnce();
  const request = kit.takeover.mock.calls[0]?.[0];
  expect(request?.replace).toEqual({ ...occupied, expires_at: NOW + 1100 });
  expect(request?.repairId).toMatch(/^[0-9a-f]{64}$/u);
  expect(request?.operation).toMatch(/^[0-9a-f]{64}$/u);
  expect(kit.cancel).not.toHaveBeenCalled();
  expect(kit.begin).toHaveBeenCalledOnce();
});

test.each([
  ["a held round", { ...found, held: true }],
  ["a round whose T includes this kit", { ...found, outside: false }],
  ["this kit's own round", { ...found, mine: true }],
])("the takeover is not offered for %s", async (_name, shown) => {
  const { kit, typed } = fakeKit({ shown });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await screen.findByRole("button", { name: "この復旧を中止する" });
  await vi.waitFor(() => {
    expect(kit.list).toHaveBeenCalled();
  });
  expect(screen.queryByRole("button", { name: TAKEOVER })).toBeNull();
});

test.each([
  ["revoked in the authenticated list", () => Promise.resolve(list("revoked"))],
  ["not confirmed active because the list fails", () => Promise.reject(new ApiFailure("network"))],
])("the takeover is not offered to a kit %s", async (_name, read) => {
  const { kit, typed } = fakeKit({ list: read });
  await showOccupied(typed);
  await vi.waitFor(() => {
    expect(kit.list).toHaveBeenCalled();
  });
  expect(screen.queryByRole("button", { name: TAKEOVER })).toBeNull();
  expect(screen.getByRole("button", { name: "この復旧を中止する" })).toBeTruthy();
});

test("a failed inquiry before the takeover sends nothing and says it could not be done", async () => {
  const { kit, typed } = fakeKit({ discover: () => Promise.reject(new ApiFailure("network")) });
  await showOccupied(typed);
  await fireEvent.click(await screen.findByRole("button", { name: TAKEOVER }));
  expect(await screen.findByText(REPAIR_TAKEOVER_REFUSED)).toBeTruthy();
  expect(kit.takeover).not.toHaveBeenCalled();
  expect(screen.getByText(repairOccupied(2))).toBeTruthy();
});

test.each([
  [
    "another round (a new ID and generation)",
    { ...found, round: roundOf("0c", 2), targetCount: 4 },
    repairOccupied(4),
  ],
  [
    "the same round now held",
    { ...found, round: { ...occupied, expires_at: NOW - 60 }, held: true },
    repairInProgress(2),
  ],
])(
  "an inquiry that returns %s sends nothing and shows that round",
  async (_name, current, text) => {
    const { kit, typed } = fakeKit({ discover: () => Promise.resolve(current) });
    await showOccupied(typed);
    await fireEvent.click(await screen.findByRole("button", { name: TAKEOVER }));
    expect(await screen.findByText(text)).toBeTruthy();
    expect(kit.takeover).not.toHaveBeenCalled();
    expect(kit.cancel).not.toHaveBeenCalled();
    // 保留の回には交代を出さない。別の通常の回には、その回の交代を出す。
    expect(screen.queryByRole("button", { name: TAKEOVER }) === null).toBe(current.held);
  },
);

test("a takeover whose result is unknown is sent again with the same body and op_id", async () => {
  let lost = true;
  const { kit, typed } = fakeKit({
    takeover: () => {
      if (!lost) return Promise.resolve(own);
      lost = false;
      return Promise.reject(new ApiFailure("invalid_response", 200));
    },
  });
  await showOccupied(typed);
  await fireEvent.click(await screen.findByRole("button", { name: TAKEOVER }));
  expect(await screen.findByText(REPAIR_TAKEOVER_UNKNOWN)).toBeTruthy();
  // 結果が分かるまでは、中止を別に出さない（同じ交代の再送だけ）。
  expect(screen.queryByRole("button", { name: "この復旧を中止する" })).toBeNull();
  expect(screen.queryByText(REPAIR_TAKEOVER_REFUSED)).toBeNull();
  await fireEvent.click(screen.getByRole("button", { name: TAKEOVER }));
  expect(await screen.findByText(REPAIR_TAKEN_OVER)).toBeTruthy();
  expect(kit.takeover).toHaveBeenCalledTimes(2);
  const sent = kit.takeover.mock.calls.map(([request]) => request);
  expect(sent[1]).toBe(sent[0]);
  // 再送の前に照会し直さない（照会は最初の一回だけ）。
  expect(kit.discover).toHaveBeenCalledOnce();
});

test.each([
  ["an explicit 4xx refusal", new ApiFailure("forbidden", 403)],
  ["a readable reply that did not take over", new RepairTakeoverDeclined()],
])("%s is shown as refused and not resent", async (_name, cause) => {
  const { kit, typed } = fakeKit({ takeover: () => Promise.reject(cause) });
  await showOccupied(typed);
  await fireEvent.click(await screen.findByRole("button", { name: TAKEOVER }));
  expect(await screen.findByText(REPAIR_TAKEOVER_REFUSED)).toBeTruthy();
  expect(screen.queryByText(REPAIR_TAKEOVER_UNKNOWN)).toBeNull();
  expect(screen.getByRole("button", { name: "この復旧を中止する" })).toBeTruthy();
  await fireEvent.click(screen.getByRole("button", { name: TAKEOVER }));
  await vi.waitFor(() => {
    expect(kit.discover).toHaveBeenCalledTimes(2);
  });
  // 明示の拒否の後は、新しい照会から新しい本文で送る（同じ op_id の再送にしない）。
  await vi.waitFor(() => {
    expect(kit.takeover).toHaveBeenCalledTimes(2);
  });
  const [first, second] = kit.takeover.mock.calls.map(([request]) => request.operation);
  expect(second).not.toBe(first);
});

test("the replaced occupant cannot take the round back: its cancel inquiry is refused and nothing is sent", async () => {
  // 旧い占有者の画面（自分の回の同意の画面）。交代の後、サーバは旧い占有者の照会を拒否する（403）。
  const { kit, typed } = fakeKit({
    discover: () => Promise.reject(new ApiFailure("forbidden", 403)),
  });
  kit.begin.mockResolvedValueOnce({ ...own, round: occupied });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await screen.findByText(REPAIR_CONFIRM_TARGETS);
  await fireEvent.click(screen.getByRole("button", { name: "中止する" }));
  expect(await screen.findByText(REPAIR_CANCEL_REFUSED)).toBeTruthy();
  expect(kit.cancel).not.toHaveBeenCalled();
  expect(kit.takeover).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: TAKEOVER })).toBeNull();
});

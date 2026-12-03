// oxlint-disable vitest/require-mock-type-parameters, eslint/max-lines-per-function, eslint/max-lines, vitest/no-conditional-in-test -- Each takeover row and each t391 regression is one case. The fake kit keeps the screen's call types; a switchable reply is fixture setup.
// F9 R-b 追補 4（t389、t374 の F3）: 別の適格なキットの原子的な交代（docs/i6-log-repair.md「別の根拠による中止・交代」）。
// 占有中の回の画面は、P の recoverer・有効・T の外のキットにだけ、旧い回の中止と新しい回の開始を一つの要求で出す。
// 送る直前の照会で、示した回（ID と世代）がなお通常の占有中と確かめ、照会が返した本文を `replace` にして送る。照会の
// 失敗・別の回・保留の回では送らない。結果が不明なら同じ本文と op_id で送り直す（L73）。旧い占有者の画面は取り返せない。
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { DeviceList, LogRepairRound } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import { RepairRoundAbsent, RepairTakeoverDeclined } from "../sync/repair-control.ts";
import {
  REPAIR_CANCEL_REFUSED,
  REPAIR_CONFIRM_TARGETS,
  REPAIR_ENDED,
  REPAIR_OWN_ROUND,
  REPAIR_ROUND_UNCONFIRMED,
  REPAIR_TAKEN_OVER,
  REPAIR_TAKEN_OVER_UNCONFIRMED,
  REPAIR_TAKEOVER_OWN_ROUND,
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

/** 交代の新しい回（このキットの回。ID は送った交代の ID）。 */
function ownFor(request: RepairTakeover | undefined): RepairBegin {
  return { ...own, round: { ...next, repair_id: request?.repairId ?? next.repair_id } };
}

function fakeKit(
  options: {
    shown?: RepairFound;
    discover?: () => Promise<RepairFound>;
    takeover?: (request: RepairTakeover) => Promise<RepairBegin>;
    current?: () => Promise<RepairBegin>;
    list?: () => Promise<DeviceList>;
  } = {},
) {
  const sent: RepairTakeover[] = [];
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
    cancel: vi.fn((_round: LogRepairRound, _operation?: string) => Promise.resolve()),
    canRestart: vi.fn(() => Promise.resolve(true)),
    // 送る直前の照会。既定は、示した回と同じ回を通常の占有中として返す（本文は別の値: 期限が照会の時点のもの）。
    discover: vi.fn(
      options.discover ??
        (() => Promise.resolve({ ...found, round: { ...occupied, expires_at: NOW + 1100 } })),
    ),
    // 交代の応答（確定）。修正前の画面が受け取る形（新しい回）でも返すので、同じ試験を前後で流せる。
    takeover: vi.fn((request: RepairTakeover) => {
      sent.push(request);
      return options.takeover?.(request) ?? Promise.resolve(ownFor(request));
    }),
    // 交代の確定の後の新しい照会（今の回）。既定は、交代の新しい回がこのキットの通常の回として返る。
    current: vi.fn(options.current ?? (() => Promise.resolve(ownFor(sent.at(-1))))),
    cancelOwnRevocation: vi.fn(() => Promise.resolve()),
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the screen uses only these members
  return { kit, typed: kit as unknown as RepairKit };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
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
  expect(await screen.findByText(REPAIR_CONFIRM_TARGETS)).toBeTruthy();
  expect(screen.getByText(REPAIR_TAKEN_OVER)).toBeTruthy();
  expect(kit.discover).toHaveBeenCalledOnce();
  // 照会が返した本文（期限が照会の時点のもの）を replace にして一度だけ送る。中止を別に送らない。
  expect(kit.takeover).toHaveBeenCalledOnce();
  const request = kit.takeover.mock.calls[0]?.[0];
  expect(request?.replace).toEqual({ ...occupied, expires_at: NOW + 1100 });
  expect(request?.repairId).toMatch(/^[0-9a-f]{64}$/u);
  expect(request?.operation).toMatch(/^[0-9a-f]{64}$/u);
  expect(kit.cancel).not.toHaveBeenCalled();
  expect(kit.begin).toHaveBeenCalledOnce();
  // 今の回は、確定の後の新しい照会で確かめる。
  expect(kit.current).toHaveBeenCalledOnce();
});

test.each([
  ["a held round", { ...found, held: true }],
  ["a round whose T includes this kit", { ...found, outside: false }],
  ["this kit's own round", { ...found, mine: true }],
])("the takeover is not offered for %s", async (_name, shown) => {
  const { kit, typed } = fakeKit({ shown });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  // 照会した回を示すまで待つ（開始の画面を離れる。このキットの回は中止を出さずに自分の回として示す: t395 G1）。
  await vi.waitFor(() => {
    expect(screen.queryByRole("button", { name: "復旧を始める" })).toBeNull();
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
    takeover: (request) => {
      if (!lost) return Promise.resolve(ownFor(request));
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

// t391 の P2（直し 1）: 期限の前に保留になった回への交代（サーバは 503）。結果不明の画面から、送らずに今の回を
// 照会でき、置き換える回（同じ ID と世代）がなお保留で占有していれば、交代はその回を閉じていないので、保留の表示と
// 保留中の中止に進む。中止は照会した回の本文で送る。
const heldNow: RepairFound = {
  ...found,
  round: { ...occupied, expires_at: NOW - 60 },
  held: true,
};

test("(t391 P2-1) an unknown takeover of a round held before its deadline can be checked without resending and leads to the held cancel", async () => {
  let inquiries = 0;
  const { kit, typed } = fakeKit({
    // 1 回目は送る直前の照会（期限の前の保留は通常の占有と区別できない）。2 回目は送らない確かめ。
    discover: () => {
      inquiries += 1;
      return Promise.resolve(
        inquiries === 1 ? { ...found, round: { ...occupied, expires_at: NOW + 1100 } } : heldNow,
      );
    },
    takeover: () => Promise.reject(new ApiFailure("unavailable", 503)),
  });
  await showOccupied(typed);
  await fireEvent.click(await screen.findByRole("button", { name: TAKEOVER }));
  expect(await screen.findByText(REPAIR_TAKEOVER_UNKNOWN)).toBeTruthy();
  await fireEvent.click(screen.getByRole("button", { name: "送らずに今の回を確かめる" }));
  expect(await screen.findByText(repairInProgress(2))).toBeTruthy();
  expect(screen.queryByText(REPAIR_TAKEOVER_UNKNOWN)).toBeNull();
  expect(screen.queryByRole("button", { name: TAKEOVER })).toBeNull();
  // 交代は一度だけ（確かめで送り直さない）。
  expect(kit.takeover).toHaveBeenCalledOnce();
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  await vi.waitFor(() => {
    expect(kit.cancel).toHaveBeenCalledOnce();
  });
  expect(kit.cancel.mock.calls[0]?.[0]).toEqual(heldNow.round);
});

/** 偽の時計（setInterval）の下で、約束と画面の更新を流す。 */
async function settle() {
  for (let turn = 0; turn < 8; turn += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each turn lets the next promise settle
    await tick();
  }
}

test("(t391 P2-1) at the replaced round's deadline an unknown takeover is checked once without resending", async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  const clock = { now: NOW };
  let inquiries = 0;
  const { kit, typed } = fakeKit({
    discover: () => {
      inquiries += 1;
      return Promise.resolve(inquiries === 1 ? found : heldNow);
    },
    takeover: () => Promise.reject(new ApiFailure("unavailable", 503)),
  });
  kit.now = () => clock.now;
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await settle();
  await fireEvent.click(screen.getByRole("button", { name: TAKEOVER }));
  await settle();
  expect(screen.getByText(REPAIR_TAKEOVER_UNKNOWN)).toBeTruthy();
  clock.now = occupied.expires_at;
  vi.advanceTimersByTime(1000);
  await settle();
  expect(screen.getByText(repairInProgress(2))).toBeTruthy();
  expect(screen.getByRole("button", { name: "この復旧を中止する" })).toBeTruthy();
  expect(kit.takeover).toHaveBeenCalledOnce();
  expect(inquiries).toBe(2);
});

test("(t391 P2-1) a check that finds the takeover's new round confirms it without resending", async () => {
  let inquiries = 0;
  const { kit, typed } = fakeKit({
    discover: () => {
      inquiries += 1;
      if (inquiries === 1) return Promise.resolve(found);
      const request = kit.takeover.mock.calls[0]?.[0];
      return Promise.resolve({
        ...found,
        round: { ...next, repair_id: request?.repairId ?? "" },
        mine: true,
      });
    },
    takeover: () => Promise.reject(new ApiFailure("network")),
  });
  await showOccupied(typed);
  await fireEvent.click(await screen.findByRole("button", { name: TAKEOVER }));
  await screen.findByText(REPAIR_TAKEOVER_UNKNOWN);
  await fireEvent.click(screen.getByRole("button", { name: "送らずに今の回を確かめる" }));
  expect(await screen.findByText(REPAIR_CONFIRM_TARGETS)).toBeTruthy();
  expect(screen.getByText(REPAIR_TAKEN_OVER)).toBeTruthy();
  expect(kit.takeover).toHaveBeenCalledOnce();
});

// t391 の P2（直し 1）: 交代の確定の後に一覧の読取りだけが失敗しても、前の回の表示と中止を残さず、自分の回を
// 「別のキット」の回として示さない。確定の文と、確かめ直しだけを出す。
test("(t391 P2-2) a list failure after a confirmed takeover keeps neither the old round nor its cancel", async () => {
  let reads = 0;
  const { kit, typed } = fakeKit({
    list: () => {
      reads += 1;
      // 画面を開いたときの一覧は読め、交代の確定の後の最初の読取りだけが失敗する。
      return reads === 2 ? Promise.reject(new ApiFailure("network")) : Promise.resolve(list());
    },
  });
  await showOccupied(typed);
  await vi.waitFor(() => {
    expect(reads).toBe(1);
  });
  await fireEvent.click(await screen.findByRole("button", { name: TAKEOVER }));
  expect(await screen.findByText(REPAIR_TAKEN_OVER_UNCONFIRMED)).toBeTruthy();
  const retry = screen.getByRole<HTMLButtonElement>("button", { name: "このキットの回を確かめる" });
  await vi.waitFor(() => {
    expect(retry.disabled).toBe(false);
  });
  // 一覧の失敗の後: 確定の文と確かめ直しだけ。前の回の文・中止・交代、同意の画面は出さない。
  expect(reads).toBe(2);
  expect(screen.getByText(REPAIR_TAKEN_OVER)).toBeTruthy();
  expect(screen.getByText(REPAIR_TAKEN_OVER_UNCONFIRMED)).toBeTruthy();
  expect(screen.queryByText(repairOccupied(2))).toBeNull();
  expect(screen.queryByRole("button", { name: "この復旧を中止する" })).toBeNull();
  expect(screen.queryByRole("button", { name: TAKEOVER })).toBeNull();
  expect(screen.queryByText(REPAIR_CONFIRM_TARGETS)).toBeNull();
  await fireEvent.click(retry);
  expect(await screen.findByText(REPAIR_CONFIRM_TARGETS)).toBeTruthy();
  expect(kit.cancel).not.toHaveBeenCalled();
  expect(kit.takeover).toHaveBeenCalledOnce();
});

// t391 の P2（直し 1）: 交代の確定の応答（保存済みのこともある）からは、今の占有も保留も言わない。今の回は確定の後の
// 新しい照会（#167 と同じ根拠）で確かめ、回が無ければ終了に進む。
test("(t391 P2-3) after a confirmed takeover the current round comes from a fresh inquiry, not from the reply", async () => {
  const { kit, typed } = fakeKit({
    // 修正前の画面が使う応答の形（保存済みの応答を期限の後に保留と読んだもの）。
    takeover: (request) =>
      Promise.resolve({
        kind: "other",
        round: { ...next, repair_id: request.repairId, expires_at: NOW - 1 },
        targetCount: 2,
        outside: true,
        held: true,
        mine: true,
      }),
    // 照会にサーバが読める `available` で答えた（回が無い）。
    current: () => Promise.reject(new RepairRoundAbsent()),
  });
  await showOccupied(typed);
  await fireEvent.click(await screen.findByRole("button", { name: TAKEOVER }));
  expect(await screen.findByText(REPAIR_ENDED)).toBeTruthy();
  expect(screen.queryByText(repairInProgress(2))).toBeNull();
  expect(screen.queryByRole("button", { name: "この復旧を中止する" })).toBeNull();
  expect(kit.current).toHaveBeenCalledOnce();
});

// t391 再確認（直し 2）の P2: 照会の HTTP 409（規則の更新・head の不一致など）と照会に合わない応答は、回が続いて
// いるかを言えない。終了に進めるのは照会の `available` の応答だけで、それ以外は確かめ直せる段階に留める。
test.each([
  ["an HTTP 409", new ApiFailure("conflict", 409)],
  ["a reply that does not fit the inquiry", new ApiFailure("conflict")],
  ["an unreadable reply", new ApiFailure("invalid_response", 200)],
])(
  "(t391 recheck P2-1) %s to the inquiry after a confirmed takeover is not shown as the end of the round",
  async (_name, cause) => {
    let fail = true;
    const { kit, typed } = fakeKit({
      current: () => {
        if (!fail) return Promise.resolve(ownFor(kit.takeover.mock.calls[0]?.[0]));
        fail = false;
        return Promise.reject(cause);
      },
    });
    await showOccupied(typed);
    await fireEvent.click(await screen.findByRole("button", { name: TAKEOVER }));
    const retry = await screen.findByRole<HTMLButtonElement>("button", {
      name: "このキットの回を確かめる",
    });
    await vi.waitFor(() => {
      expect(retry.disabled).toBe(false);
    });
    expect(kit.current).toHaveBeenCalledOnce();
    expect(screen.queryByText(REPAIR_ENDED)).toBeNull();
    expect(screen.queryByRole("button", { name: "このキットで復旧を始める" })).toBeNull();
    expect(screen.getByText(REPAIR_TAKEN_OVER_UNCONFIRMED)).toBeTruthy();
    await fireEvent.click(retry);
    expect(await screen.findByText(REPAIR_CONFIRM_TARGETS)).toBeTruthy();
  },
);

// t391 再確認（直し 2）の P2: 結果不明の交代の確かめで、このキット自身の別の回（交代の ID と違う。別のタブで始めた
// など）が見えた。元の交代の結果とは別に扱い、同じ再送の控えを残す。その回をこのキットの回として示し、中止は出さない。
test("(t391 recheck P2-2) a check that finds this kit's other round keeps the resend and offers no cancel", async () => {
  let inquiries = 0;
  const otherOwn: RepairFound = {
    ...found,
    round: { ...next, repair_id: "0d".repeat(32) },
    mine: true,
  };
  const { kit, typed } = fakeKit({
    discover: () => {
      inquiries += 1;
      return Promise.resolve(inquiries === 1 ? found : otherOwn);
    },
    takeover: () => Promise.reject(new ApiFailure("network")),
  });
  await showOccupied(typed);
  await fireEvent.click(await screen.findByRole("button", { name: TAKEOVER }));
  await screen.findByText(REPAIR_TAKEOVER_UNKNOWN);
  await fireEvent.click(screen.getByRole("button", { name: "送らずに今の回を確かめる" }));
  expect(await screen.findByText(REPAIR_TAKEOVER_OWN_ROUND)).toBeTruthy();
  const resend = screen.getByRole<HTMLButtonElement>("button", { name: TAKEOVER });
  await vi.waitFor(() => {
    expect(resend.disabled).toBe(false);
  });
  // 自分の回を「別のキット」の回として示さず、中止も出さない。結果不明の控えは残る。
  expect(screen.queryByText(repairOccupied(2))).toBeNull();
  expect(screen.queryByRole("button", { name: "この復旧を中止する" })).toBeNull();
  expect(screen.getByText(REPAIR_TAKEOVER_UNKNOWN)).toBeTruthy();
  expect(kit.cancel).not.toHaveBeenCalled();
  // 押し直すと、同じ交代（同じ本文と op_id）を送り直す。
  await fireEvent.click(resend);
  await vi.waitFor(() => {
    expect(kit.takeover).toHaveBeenCalledTimes(2);
  });
  const sent = kit.takeover.mock.calls.map(([request]) => request);
  expect(sent[1]).toBe(sent[0]);
  expect(kit.cancel).not.toHaveBeenCalled();
});

// t391 再確認 2（直し 3）の P2: 自分の別の回が見えた後、同じ交代の再送がサーバに明示に拒否された（409。元の交代の
// 記録が無く、今の回と replace が違う）。最後に確かめた自分の回を前の回の表示と中止で上書きせず、今の回を照会し直す。
const otherOwn: RepairFound = {
  ...found,
  round: { ...next, repair_id: "0d".repeat(32) },
  mine: true,
};

/** 結果不明 → 確かめで自分の別の回 → 同じ交代の再送が 409。`current` は再送の拒否の後の照会。 */
async function refusedAfterOwnRound(current: () => Promise<RepairBegin>) {
  let inquiries = 0;
  let sends = 0;
  const fake = fakeKit({
    discover: () => {
      inquiries += 1;
      return Promise.resolve(inquiries === 1 ? found : otherOwn);
    },
    takeover: () => {
      sends += 1;
      return Promise.reject(
        sends === 1 ? new ApiFailure("network") : new ApiFailure("conflict", 409),
      );
    },
    current,
  });
  await showOccupied(fake.typed);
  await fireEvent.click(await screen.findByRole("button", { name: TAKEOVER }));
  await screen.findByText(REPAIR_TAKEOVER_UNKNOWN);
  await fireEvent.click(screen.getByRole("button", { name: "送らずに今の回を確かめる" }));
  await screen.findByText(REPAIR_TAKEOVER_OWN_ROUND);
  const resend = screen.getByRole<HTMLButtonElement>("button", { name: TAKEOVER });
  await vi.waitFor(() => {
    expect(resend.disabled).toBe(false);
  });
  await fireEvent.click(resend);
  await vi.waitFor(() => {
    expect(fake.kit.current).toHaveBeenCalledOnce();
  });
  return fake.kit;
}

/** 前の回の表示（「別のキット」）・中止・交代に戻らず、中止は送らない。 */
function expectNoOldRound(kit: ReturnType<typeof fakeKit>["kit"]) {
  expect(screen.queryByText(repairOccupied(2))).toBeNull();
  expect(screen.queryByRole("button", { name: "この復旧を中止する" })).toBeNull();
  expect(screen.queryByRole("button", { name: TAKEOVER })).toBeNull();
  expect(kit.takeover).toHaveBeenCalledTimes(2);
  expect(kit.cancel).not.toHaveBeenCalled();
}

test("(t391 recheck 2) a resend refused after this kit's other round was seen goes to this kit's round from a fresh inquiry", async () => {
  const kit = await refusedAfterOwnRound(() => Promise.resolve({ ...own, round: otherOwn.round }));
  // 今の回はこのキットの回: 自分の回として対象の確認へ（交代の確定の文は出さない）。
  expect(await screen.findByText(REPAIR_CONFIRM_TARGETS)).toBeTruthy();
  expect(screen.queryByText(REPAIR_TAKEN_OVER)).toBeNull();
  expectNoOldRound(kit);
});

test("(t391 recheck 2) a resend refused after this kit's other round was seen stays checkable when the fresh inquiry fails", async () => {
  const kit = await refusedAfterOwnRound(() => Promise.reject(new ApiFailure("conflict", 409)));
  const retry = await screen.findByRole<HTMLButtonElement>("button", {
    name: "このキットの回を確かめる",
  });
  await vi.waitFor(() => {
    expect(retry.disabled).toBe(false);
  });
  expect(screen.getByText(REPAIR_TAKEOVER_REFUSED)).toBeTruthy();
  expect(screen.getByText(REPAIR_TAKEN_OVER_UNCONFIRMED)).toBeTruthy();
  expect(screen.queryByText(REPAIR_TAKEN_OVER)).toBeNull();
  expectNoOldRound(kit);
});

// t395 ゲートの G1（直し 4）: 照会が、このキット自身の保留でない別の回（mine && !held）を返した。入口は 3 つ
// （交代の送る前の照会、「この復旧を中止する」の送る前の照会、期限の照会）。どれも「別のキット」の回として示さず、
// 中止を出さず送らない。自分の回の対象の確認の画面へ進む道だけを出す。
const ownOther: RepairFound = {
  ...found,
  round: { ...next, repair_id: "0e".repeat(32), generation: 2 },
  mine: true,
};

/** 自分の回として示し、「別のキット」の文・中止・交代を出さず、中止も交代も送っていない。 */
function expectOwnRound(kit: ReturnType<typeof fakeKit>["kit"]) {
  expect(screen.getByText(REPAIR_OWN_ROUND)).toBeTruthy();
  expect(screen.queryByText(repairOccupied(2))).toBeNull();
  expect(screen.queryByRole("button", { name: "この復旧を中止する" })).toBeNull();
  expect(screen.queryByRole("button", { name: TAKEOVER })).toBeNull();
  expect(kit.cancel).not.toHaveBeenCalled();
  expect(kit.takeover).not.toHaveBeenCalled();
}

test("(t395 G1) the takeover's inquiry finding this kit's other round shows it as this kit's round, with no cancel", async () => {
  const { kit, typed } = fakeKit({
    discover: () => Promise.resolve(ownOther),
    current: () => Promise.resolve({ ...own, round: ownOther.round }),
  });
  await showOccupied(typed);
  await fireEvent.click(await screen.findByRole("button", { name: TAKEOVER }));
  expect(await screen.findByText(REPAIR_OWN_ROUND)).toBeTruthy();
  expectOwnRound(kit);
  // 自分の回の対象の確認の画面へ進む（そこでの中止は自分の回として示した上での操作）。
  await fireEvent.click(screen.getByRole("button", { name: "このキットの回の対象の確認に進む" }));
  expect(await screen.findByText(REPAIR_CONFIRM_TARGETS)).toBeTruthy();
  expect(screen.queryByText(REPAIR_TAKEN_OVER)).toBeNull();
  expect(kit.cancel).not.toHaveBeenCalled();
});

test("(t395 G1) the cancel's inquiry finding this kit's other round shows it as this kit's round and sends no cancel", async () => {
  const { kit, typed } = fakeKit({ discover: () => Promise.resolve(ownOther) });
  await showOccupied(typed);
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  expect(await screen.findByText(REPAIR_OWN_ROUND)).toBeTruthy();
  expectOwnRound(kit);
});

test("(t395 G1) the deadline inquiry finding this kit's other round shows it as this kit's round", async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  const clock = { now: NOW };
  const { kit, typed } = fakeKit({ discover: () => Promise.resolve(ownOther) });
  kit.now = () => clock.now;
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await settle();
  expect(screen.getByText(repairOccupied(2))).toBeTruthy();
  clock.now = occupied.expires_at;
  vi.advanceTimersByTime(1000);
  await settle();
  expect(kit.discover).toHaveBeenCalledOnce();
  expectOwnRound(kit);
});

// t399（L148 直し 1）: 期限の照会が確かめられなかった（HTTP 409 など）間は、「今の回を確かめる」だけを出す。
const RECHECK = "今の回を確かめる";
const OWN_CONTINUE = "このキットの回の対象の確認に進む";

test("(t399 P2) an own round whose deadline inquiry is unconfirmed shows only the recheck, then the own continue after it", async () => {
  vi.useFakeTimers({ toFake: ["setInterval"] });
  const clock = { now: NOW };
  const { kit, typed } = fakeKit({
    discover: () => Promise.reject(new ApiFailure("conflict", 409)),
  });
  kit.now = () => clock.now;
  await showOccupied(typed);
  // 1 回目の期限の照会: このキット自身の通常の回が返る（#171 どおり、対象の確認への操作だけ）。
  kit.discover.mockResolvedValueOnce({ ...found, round: next, mine: true });
  clock.now = occupied.expires_at;
  vi.advanceTimersByTime(1000);
  await settle();
  expect(screen.getByText(REPAIR_OWN_ROUND)).toBeTruthy();
  expect(screen.getByRole("button", { name: OWN_CONTINUE })).toBeTruthy();
  // 2 回目の期限の照会（その回の期限）: HTTP 409。確かめ直しだけ。
  clock.now = next.expires_at;
  vi.advanceTimersByTime(1000);
  await settle();
  expect(kit.discover).toHaveBeenCalledTimes(2);
  expect(screen.getByText(REPAIR_ROUND_UNCONFIRMED)).toBeTruthy();
  expect(screen.getByRole("button", { name: RECHECK })).toBeTruthy();
  expect(screen.queryByRole("button", { name: OWN_CONTINUE })).toBeNull();
  expect(screen.queryByRole("button", { name: "この復旧を中止する" })).toBeNull();
  expect(screen.queryByRole("button", { name: TAKEOVER })).toBeNull();
  // 確かめ直しが自分の通常の回を返せば、対象の確認への操作に戻る（中止は出さない）。
  kit.discover.mockResolvedValueOnce({ ...found, round: next, mine: true });
  await fireEvent.click(screen.getByRole("button", { name: RECHECK }));
  await settle();
  expect(screen.getByText(REPAIR_OWN_ROUND)).toBeTruthy();
  expect(screen.getByRole("button", { name: OWN_CONTINUE })).toBeTruthy();
  expect(screen.queryByRole("button", { name: RECHECK })).toBeNull();
  expect(screen.queryByText(REPAIR_ROUND_UNCONFIRMED)).toBeNull();
  expect(screen.queryByRole("button", { name: "この復旧を中止する" })).toBeNull();
  expect(kit.current).not.toHaveBeenCalled();
  expect(kit.cancel).not.toHaveBeenCalled();
  expect(kit.takeover).not.toHaveBeenCalled();
});

test.each([
  ["cancel", "この復旧を中止する", REPAIR_CANCEL_REFUSED],
  ["takeover", TAKEOVER, REPAIR_TAKEOVER_REFUSED],
])(
  "(t399 P3) a prior %s refusal is not carried into an unconfirmed deadline inquiry",
  async (_, name, refusal) => {
    vi.useFakeTimers({ toFake: ["setInterval"] });
    const clock = { now: NOW };
    const { kit, typed } = fakeKit({
      discover: () => Promise.reject(new ApiFailure("conflict", 409)),
    });
    kit.now = () => clock.now;
    await showOccupied(typed);
    // 送る直前の照会が失敗して、送らずに拒否の文が出る。
    await fireEvent.click(await screen.findByRole("button", { name }));
    await settle();
    expect(screen.getByText(refusal)).toBeTruthy();
    clock.now = occupied.expires_at;
    vi.advanceTimersByTime(1000);
    await settle();
    expect(screen.getByText(REPAIR_ROUND_UNCONFIRMED)).toBeTruthy();
    expect(screen.queryByText(refusal)).toBeNull();
    expect(screen.queryByRole("button", { name: TAKEOVER })).toBeNull();
    expect(screen.getByRole("button", { name: RECHECK })).toBeTruthy();
    expect(kit.cancel).not.toHaveBeenCalled();
    expect(kit.takeover).not.toHaveBeenCalled();
  },
);

// oxlint-disable vitest/require-mock-type-parameters, eslint/max-lines-per-function, eslint/max-lines, vitest/no-conditional-in-test -- Each L129 row of the kit screen is one case. The fake kit keeps the screen's call types; a switchable refusal is fixture setup.
// F9 R-b 追補（t377、直し 1）: キットの画面の L129 の行（docs/i6-log-repair.md「共通: 利用者に見えるもの」）。
// (1) ログの読取りが 503 で一覧の件数だけを照合できたキットは、初めて観測してから 30 分で中止の導線を出す。導線は
//     認証済みの照会で段階 U の保留にある回を確かめて示し、示した回（ID と世代）がなお保留にある場合だけ中止を送る。
//     受付と拒否の文は表のとおりで、資格を照合できた場合だけ再開を案内する。
// (3) 30 分は保留を初めて観測した時刻から測り、通常の回を照会した時刻からは測らない。期限に達した通常の回は、
//     端末の時計で切り替えず、同じ回をサーバに照会し直す。
// (2) 同じ回で N の保存を確定できなかった K は、回が中止された画面から新しい回へ進む。
import { cleanup, fireEvent, render, screen } from "@testing-library/svelte";
import { tick } from "svelte";
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { DeviceList, LogRepairRound } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import {
  REPAIR_CANCEL_REFUSED,
  REPAIR_CANCEL_UNKNOWN,
  REPAIR_CANCELLED,
  REPAIR_CANCELLED_RESTART,
  REPAIR_BROWSER_NOT_RETIRED,
  REPAIR_ENDED,
  REPAIR_OVERDUE,
  REPAIR_OVERDUE_MS,
  REPAIR_REVOKED,
  REPAIR_STOPPED,
  repairInProgress,
  repairOccupied,
} from "../ui/repair-text.ts";
import type { RepairBegin, RepairFound, RepairKit } from "./repair-kit.ts";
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

const held = roundUntil(NOW - 60);
const heldFound: RepairFound = { round: held, targetCount: 2, outside: true, held: true };

function fakeKit(
  options: {
    begin?: () => Promise<RepairBegin>;
    cancel?: () => Promise<void>;
    discover?: () => Promise<RepairFound>;
    canRestart?: boolean;
  } = {},
) {
  const round = roundUntil(NOW + 1800);
  const clock = { now: NOW };
  const kit = {
    key: KEY,
    diagnosis: { failed: round.range.failed, previous: { head: round.range.previous } },
    expiredKits: [] as string[],
    now: () => clock.now,
    list: vi.fn(() => Promise.resolve(list)),
    begin: vi.fn(options.begin ?? (() => Promise.reject(new Error("unused")))),
    targets: vi.fn(() => []),
    revoke: vi.fn(() => Promise.resolve()),
    cancel: vi.fn(options.cancel ?? (() => Promise.resolve())),
    canRestart: vi.fn(() => Promise.resolve(options.canRestart ?? true)),
    discover: vi.fn(options.discover ?? (() => Promise.resolve(heldFound))),
    cancelOwnRevocation: vi.fn(() => Promise.resolve()),
    free: vi.fn(),
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the screen uses only these members
  return { kit, clock, typed: kit as unknown as RepairKit };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const other = (found: RepairFound): RepairBegin => ({ kind: "other", ...found });

/** 偽の時計（setInterval）の下で、約束と画面の更新を流す。 */
async function settle() {
  for (let round = 0; round < 5; round += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each turn lets the next promise settle
    await tick();
  }
}

test("(1) a held round is cancellable after its fixed deadline with the L129 texts, bound to the shown round", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "performance"] });
  const { kit, typed } = fakeKit({ begin: () => Promise.resolve(other(heldFound)) });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await settle();
  // 保留の回は、確定を確かめられない（残り時間でなく L129 の文）。
  expect(screen.getByText(repairInProgress(2))).toBeTruthy();
  expect(screen.queryByText(repairOccupied(2))).toBeNull();
  vi.advanceTimersByTime(REPAIR_OVERDUE_MS + 1000);
  await settle();
  expect(screen.getByText(REPAIR_OVERDUE)).toBeTruthy();
  vi.useRealTimers();
  const cancel = screen.getByRole<HTMLButtonElement>("button", { name: "この復旧を中止する" });
  expect(cancel.disabled).toBe(false);
  await fireEvent.click(cancel);
  expect(await screen.findByText(REPAIR_CANCELLED)).toBeTruthy();
  // 送る直前に同じ回がなお保留にあることを照会してから、示した回を中止する。
  expect(kit.discover).toHaveBeenCalledOnce();
  expect(kit.cancel).toHaveBeenCalledWith(held, expect.any(String));
  expect(kit.canRestart).toHaveBeenCalledWith(true);
  expect(screen.getByText(REPAIR_CANCELLED_RESTART)).toBeTruthy();
  expect(screen.getByRole("button", { name: "このキットで復旧を始める" })).toBeTruthy();
  expect(screen.queryByText(REPAIR_ENDED)).toBeNull();
});

test("(1) a held round replaced before the cancellation is shown again and not cancelled", async () => {
  const next = { ...roundUntil(NOW + 1800), repair_id: "0c".repeat(32), generation: 3 };
  const { kit, typed } = fakeKit({
    begin: () => Promise.resolve(other(heldFound)),
    discover: () => Promise.resolve({ round: next, targetCount: 4, outside: true, held: false }),
  });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await screen.findByText(repairInProgress(2));
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  // 別の通常の回になっていた。送らずに、新しい回を示す。
  expect(await screen.findByText(repairOccupied(4))).toBeTruthy();
  expect(kit.cancel).not.toHaveBeenCalled();
});

test("(1) a refused cancellation says so without guessing, and an unverified kit is not invited to restart", async () => {
  let refuse = true;
  const { typed } = fakeKit({
    begin: () => Promise.resolve(other({ ...heldFound, outside: false })),
    discover: () => Promise.resolve({ ...heldFound, outside: false }),
    cancel: () => (refuse ? Promise.reject(new ApiFailure("forbidden")) : Promise.resolve()),
    canRestart: false,
  });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await screen.findByText(repairInProgress(2));
  // この端末が観測してから 30 分に満たない。
  expect(screen.queryByText(REPAIR_OVERDUE)).toBeNull();
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  expect(await screen.findByText(REPAIR_CANCEL_REFUSED)).toBeTruthy();
  expect(screen.queryByText("forbidden")).toBeNull();
  refuse = false;
  const cancel = screen.getByRole<HTMLButtonElement>("button", { name: "この復旧を中止する" });
  await vi.waitFor(() => {
    expect(cancel.disabled).toBe(false);
  });
  await fireEvent.click(cancel);
  expect(await screen.findByText(REPAIR_CANCELLED)).toBeTruthy();
  expect(screen.queryByText(REPAIR_CANCELLED_RESTART)).toBeNull();
  expect(screen.queryByRole("button", { name: "このキットで復旧を始める" })).toBeNull();
});

test("(3) 30 minutes start at the first held observation, not when a normal round was queried", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "performance"] });
  const normal = roundUntil(NOW + 1800);
  let found: RepairFound = { round: normal, targetCount: 2, outside: true, held: false };
  const { kit, clock, typed } = fakeKit({
    begin: () => Promise.resolve(other(found)),
    discover: () => Promise.resolve(found),
  });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await settle();
  expect(screen.getByText(repairOccupied(2))).toBeTruthy();
  // 端末の時計だけが進んでも、通常の回を確定を確認できない回とは扱わない。
  vi.advanceTimersByTime(REPAIR_OVERDUE_MS + 60_000);
  await settle();
  expect(screen.getByText(repairOccupied(2))).toBeTruthy();
  expect(screen.queryByText(REPAIR_OVERDUE)).toBeNull();
  expect(kit.discover).not.toHaveBeenCalled();
  // 期限に達したら同じ回を照会し直す。保留で返れば、その時刻から 30 分を測る。
  found = { ...found, held: true };
  clock.now = normal.expires_at;
  vi.advanceTimersByTime(1000);
  await settle();
  expect(screen.getByText(repairInProgress(2))).toBeTruthy();
  expect(kit.discover).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(REPAIR_OVERDUE_MS - 60_000);
  await settle();
  expect(screen.queryByText(REPAIR_OVERDUE)).toBeNull();
  vi.advanceTimersByTime(61_000);
  await settle();
  expect(screen.getByText(REPAIR_OVERDUE)).toBeTruthy();
});

test("(3) a normal round that ended at its deadline is not shown as unconfirmed", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "performance"] });
  const normal = roundUntil(NOW + 1800);
  const { kit, clock, typed } = fakeKit({
    begin: () =>
      Promise.resolve(other({ round: normal, targetCount: 2, outside: true, held: false })),
    discover: () => Promise.reject(new ApiFailure("conflict")),
  });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await settle();
  expect(screen.getByText(repairOccupied(2))).toBeTruthy();
  clock.now = normal.expires_at;
  vi.advanceTimersByTime(1000);
  await settle();
  expect(screen.getByText(REPAIR_ENDED)).toBeTruthy();
  expect(screen.queryByText(repairInProgress(2))).toBeNull();
  expect(screen.queryByRole("button", { name: "この復旧を中止する" })).toBeNull();
  expect(kit.cancel).not.toHaveBeenCalled();
});

test("(3) without evidence at the deadline the screen falls back to the generic stop", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "performance"] });
  const normal = roundUntil(NOW + 1800);
  const { clock, typed } = fakeKit({
    begin: () =>
      Promise.resolve(other({ round: normal, targetCount: 2, outside: true, held: false })),
    discover: () => Promise.reject(new ApiFailure("unavailable")),
  });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await settle();
  expect(screen.getByText(repairOccupied(2))).toBeTruthy();
  clock.now = normal.expires_at;
  vi.advanceTimersByTime(1000);
  await settle();
  expect(screen.getByText(REPAIR_STOPPED)).toBeTruthy();
});

test("(1) a kit that only read the count waits 30 minutes, then shows the held round before cancelling it", async () => {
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
  expect(screen.queryByRole("button", { name: "中止できる回を確かめる" })).toBeNull();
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
  // 件数だけでは中止の対象が分からない。まず照会で保留の回を確かめて示す（まだ送らない）。
  await fireEvent.click(screen.getByRole("button", { name: "中止できる回を確かめる" }));
  expect(await screen.findByText(repairOccupied(2))).toBeTruthy();
  expect(screen.getByText(/第 2 世代/u)).toBeTruthy();
  expect(kit.cancel).not.toHaveBeenCalled();
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  expect(await screen.findByText(REPAIR_CANCELLED)).toBeTruthy();
  expect(kit.discover).toHaveBeenCalledTimes(2);
  expect(kit.cancel).toHaveBeenCalledExactlyOnceWith(held, expect.any(String));
  expect(screen.getByText(REPAIR_CANCELLED_RESTART)).toBeTruthy();
  await fireEvent.click(screen.getByRole("button", { name: "このキットで復旧を始める" }));
  expect(onrestart).toHaveBeenCalledWith(typed);
});

test("(1) review: the count-only screen never cancels a normal round started after the held one ended", async () => {
  const normal = { ...roundUntil(NOW + 1800), repair_id: "0d".repeat(32), generation: 3 };
  const { kit, typed } = fakeKit({
    discover: () => Promise.resolve({ round: normal, targetCount: 1, outside: true, held: false }),
  });
  const onrecheck = vi.fn();
  render(RepairPending, {
    count: 1,
    since: performance.now() - REPAIR_OVERDUE_MS,
    open: () => Promise.resolve(typed),
    onrecheck,
    onrestart: vi.fn(),
  });
  await fireEvent.click(screen.getByRole("button", { name: "中止できる回を確かめる" }));
  await vi.waitFor(() => {
    expect(onrecheck).toHaveBeenCalledOnce();
  });
  expect(kit.cancel).not.toHaveBeenCalled();
});

test("(1)(3) a shown held round replaced before the confirmation is not cancelled, and its 30 minutes start again", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "performance"] });
  const normal = { ...roundUntil(NOW + 1800), repair_id: "0e".repeat(32), generation: 3 };
  const replaced = { round: { ...held, repair_id: "0f".repeat(32), generation: 4 } };
  const answers: RepairFound[] = [
    heldFound,
    { ...heldFound, ...replaced },
    { ...heldFound, ...replaced },
    { round: normal, targetCount: 1, outside: true, held: false },
  ];
  const { kit, typed } = fakeKit({
    discover: () => Promise.resolve(answers.shift() ?? heldFound),
  });
  const onrecheck = vi.fn();
  render(RepairPending, {
    count: 2,
    since: performance.now() - REPAIR_OVERDUE_MS,
    open: () => Promise.resolve(typed),
    onrecheck,
    onrestart: vi.fn(),
  });
  await fireEvent.click(screen.getByRole("button", { name: "中止できる回を確かめる" }));
  await settle();
  expect(screen.getByText(/第 2 世代/u)).toBeTruthy();
  // 確認の直前の照会で別の保留の回に変わった。送らずに新しい回を示す。
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  await settle();
  expect(screen.getByText(/第 4 世代/u)).toBeTruthy();
  expect(kit.cancel).not.toHaveBeenCalled();
  // 前の回の 30 分は持ち越さない。新しく確認した回を起点に、改めて 30 分を待つ。
  expect(screen.queryByText(REPAIR_OVERDUE)).toBeNull();
  expect(screen.queryByRole("button", { name: "この復旧を中止する" })).toBeNull();
  vi.advanceTimersByTime(REPAIR_OVERDUE_MS + 1000);
  await settle();
  expect(screen.getByText(REPAIR_OVERDUE)).toBeTruthy();
  // 改めて確認すると、その回（第 4 世代）に結んで中止する。
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  await settle();
  expect(screen.getByText(REPAIR_CANCELLED)).toBeTruthy();
  expect(kit.cancel).toHaveBeenCalledExactlyOnceWith(replaced.round, expect.any(String));
  expect(onrecheck).not.toHaveBeenCalled();
});

test("(1) a cancellation that cannot reach the round is refused with the L129 text", async () => {
  const { kit, typed } = fakeKit({ discover: () => Promise.reject(new ApiFailure("unavailable")) });
  render(RepairPending, {
    count: 1,
    since: performance.now() - REPAIR_OVERDUE_MS,
    open: () => Promise.resolve(typed),
    onrecheck: vi.fn(),
    onrestart: vi.fn(),
  });
  await fireEvent.click(screen.getByRole("button", { name: "中止できる回を確かめる" }));
  expect(await screen.findByText(REPAIR_CANCEL_REFUSED)).toBeTruthy();
  expect(kit.cancel).not.toHaveBeenCalled();
  expect(screen.queryByText(REPAIR_CANCELLED)).toBeNull();
});

test("(2) a round the flow cancelled at the reshare limit leads to a new round, and an unretired N is named", async () => {
  const round = roundUntil(NOW + 1800);
  const { kit, typed } = fakeKit({
    begin: () =>
      Promise.resolve({ kind: "own", round, targetCount: 1, expiredKits: [], storedRevoke: true }),
  });
  vi.stubGlobal("open", () => ({ closed: false, postMessage: vi.fn() }));
  flow.send.mockRejectedValue(new RepairActivationConflict(false));
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await fireEvent.click(await screen.findByRole("button", { name: "前の失効の要求を照合する" }));
  await screen.findByText(REPAIR_REVOKED);
  await fireEvent.click(screen.getByRole("button", { name: "新しいブラウザで続ける" }));
  expect(await screen.findByText(REPAIR_CANCELLED)).toBeTruthy();
  // 回の中止は手順（sendRepair）がサーバの受付を照合して済ませている。画面は送り直さない。
  expect(kit.cancel).not.toHaveBeenCalled();
  expect(screen.getByText(REPAIR_BROWSER_NOT_RETIRED)).toBeTruthy();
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

/** 開始したキットの開いたままの画面（失効の後）。表示している回は `round`。 */
async function revokedTab(round: LogRepairRound, options: Parameters<typeof fakeKit>[0] = {}) {
  const made = fakeKit({
    begin: () =>
      Promise.resolve({ kind: "own", round, targetCount: 1, expiredKits: [], storedRevoke: true }),
    ...options,
  });
  render(Repair, { kit: made.typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await fireEvent.click(await screen.findByRole("button", { name: "前の失効の要求を照合する" }));
  await screen.findByText(REPAIR_REVOKED);
  return made;
}

test("(t382) the initiating kit's open tab confirms its round is held before cancelling, then shows the L129 receipt", async () => {
  const { kit } = await revokedTab(held);
  await fireEvent.click(screen.getByRole("button", { name: "中止する" }));
  expect(await screen.findByText(REPAIR_CANCELLED)).toBeTruthy();
  expect(screen.getByText(REPAIR_CANCELLED_RESTART)).toBeTruthy();
  expect(screen.queryByText(REPAIR_ENDED)).toBeNull();
  // 送る前に照会し（server_time とその後の照会）、示した回そのものを中止する。
  expect(kit.discover).toHaveBeenCalledOnce();
  expect(kit.discover.mock.invocationCallOrder[0]).toBeLessThan(
    kit.cancel.mock.invocationCallOrder[0] ?? 0,
  );
  expect(kit.cancel).toHaveBeenCalledWith(held, expect.any(String));
  expect(kit.canRestart).toHaveBeenCalledWith(true);
});

test("(t382) the initiating kit's open tab cancels an ordinary round as before", async () => {
  const round = roundUntil(NOW + 1800);
  const { kit } = await revokedTab(round, {
    discover: () => Promise.resolve({ round, targetCount: 1, outside: true, held: false }),
  });
  await fireEvent.click(screen.getByRole("button", { name: "中止する" }));
  expect(await screen.findByText(REPAIR_ENDED)).toBeTruthy();
  expect(screen.queryByText(REPAIR_CANCELLED)).toBeNull();
  expect(kit.cancel).toHaveBeenCalledWith(round, expect.any(String));
  expect(kit.canRestart).not.toHaveBeenCalled();
});

test.each([
  ["the time lookup", new ApiFailure("network")],
  ["the inquiry", new ApiFailure("unavailable")],
])(
  "(t383-1) when %s fails, the open tab sends no cancellation and claims no end",
  async (_, failure) => {
    const { kit } = await revokedTab(held, { discover: () => Promise.reject(failure) });
    await fireEvent.click(screen.getByRole("button", { name: "中止する" }));
    // 保留かどうかを確かめられない。送らず、受付・終了を言わない（L73）。
    expect(await screen.findByText(REPAIR_CANCEL_REFUSED)).toBeTruthy();
    expect(kit.cancel).not.toHaveBeenCalled();
    expect(screen.queryByText(REPAIR_ENDED)).toBeNull();
    expect(screen.queryByText(REPAIR_CANCELLED)).toBeNull();
    expect(screen.getByText(REPAIR_REVOKED)).toBeTruthy();
  },
);

test.each([
  ["another ID", { repair_id: "0d".repeat(32) }],
  ["another generation", { generation: 3 }],
])(
  "(t383-2) an inquiry that returns %s sends nothing and shows the returned round",
  async (_, change) => {
    const next = { ...held, ...change };
    const { kit } = await revokedTab(held, {
      discover: () => Promise.resolve({ round: next, targetCount: 4, outside: true, held: true }),
    });
    await fireEvent.click(screen.getByRole("button", { name: "中止する" }));
    expect(await screen.findByText(repairInProgress(4))).toBeTruthy();
    expect(kit.cancel).not.toHaveBeenCalled();
    expect(screen.queryByText(REPAIR_ENDED)).toBeNull();
  },
);

test.each([
  ["the open tab", "中止する", true],
  ["a reopened kit", "この復旧を中止する", false],
])(
  "(t383-3) %s cancels with the body the inquiry returned, not the shown one",
  async (_, name, open) => {
    // 同じ ID と世代で、照会が返した本文（期限）が表示の本文と違う。
    const requeried = { ...held, expires_at: held.expires_at - 30 };
    const options = {
      discover: () => Promise.resolve({ ...heldFound, round: requeried }),
    };
    const kit = open
      ? (await revokedTab(held, options)).kit
      : (() => {
          const made = fakeKit({ begin: () => Promise.resolve(other(heldFound)), ...options });
          render(Repair, { kit: made.typed });
          return made.kit;
        })();
    if (!open) {
      await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
      await screen.findByText(repairInProgress(2));
    }
    await fireEvent.click(screen.getByRole("button", { name }));
    expect(await screen.findByText(REPAIR_CANCELLED)).toBeTruthy();
    expect(kit.cancel).toHaveBeenCalledExactlyOnceWith(requeried, expect.any(String));
  },
);

test.each([
  ["a broken 200 reply", new ApiFailure("invalid_response", 200)],
  ["a lost reply", new ApiFailure("network")],
  ["a 503", new ApiFailure("unavailable", 503)],
])(
  "(t383-4) %s to a held cancellation is unknown, and the same request is sent again to confirm it",
  async (_, failure) => {
    let first = true;
    const { kit } = await revokedTab(held, {
      cancel: () => {
        if (!first) return Promise.resolve();
        first = false;
        return Promise.reject(failure);
      },
    });
    await fireEvent.click(screen.getByRole("button", { name: "中止する" }));
    // 受付・拒否・終了のどれも言わない。
    expect(await screen.findByText(REPAIR_CANCEL_UNKNOWN)).toBeTruthy();
    expect(screen.queryByText(REPAIR_CANCEL_REFUSED)).toBeNull();
    expect(screen.queryByText(REPAIR_CANCELLED)).toBeNull();
    expect(screen.queryByText(REPAIR_ENDED)).toBeNull();
    const again = screen.getByRole<HTMLButtonElement>("button", { name: "中止する" });
    await vi.waitFor(() => {
      expect(again.disabled).toBe(false);
    });
    await fireEvent.click(again);
    expect(await screen.findByText(REPAIR_CANCELLED)).toBeTruthy();
    // 照会し直さず、同じ本文と op_id を送り直した。
    expect(kit.discover).toHaveBeenCalledOnce();
    expect(kit.cancel).toHaveBeenCalledTimes(2);
    expect(kit.cancel.mock.calls[0]).toEqual([held, expect.any(String)]);
    expect(kit.cancel.mock.calls[1]).toEqual(kit.cancel.mock.calls[0]);
  },
);

test("(t383-4) the count-only screen also treats a broken reply as unknown and sends the inquiry's body again", async () => {
  const requeried = { ...held, expires_at: held.expires_at - 30 };
  let first = true;
  const { kit, typed } = fakeKit({
    discover: () => Promise.resolve({ ...heldFound, round: requeried }),
    cancel: () => {
      if (!first) return Promise.resolve();
      first = false;
      return Promise.reject(new ApiFailure("invalid_response", 200));
    },
  });
  render(RepairPending, {
    count: 3,
    since: performance.now() - REPAIR_OVERDUE_MS,
    open: () => Promise.resolve(typed),
    onrecheck: vi.fn(),
    onrestart: vi.fn(),
  });
  await fireEvent.click(screen.getByRole("button", { name: "中止できる回を確かめる" }));
  await fireEvent.click(await screen.findByRole("button", { name: "この復旧を中止する" }));
  expect(await screen.findByText(REPAIR_CANCEL_UNKNOWN)).toBeTruthy();
  expect(screen.queryByText(REPAIR_CANCEL_REFUSED)).toBeNull();
  const again = screen.getByRole<HTMLButtonElement>("button", { name: "この復旧を中止する" });
  await vi.waitFor(() => {
    expect(again.disabled).toBe(false);
  });
  await fireEvent.click(again);
  expect(await screen.findByText(REPAIR_CANCELLED)).toBeTruthy();
  expect(kit.cancel).toHaveBeenCalledTimes(2);
  expect(kit.cancel.mock.calls[0]).toEqual([requeried, expect.any(String)]);
  expect(kit.cancel.mock.calls[1]).toEqual(kit.cancel.mock.calls[0]);
});

test("(t382) a refused cancellation of the initiating kit's held round says so without guessing", async () => {
  const { kit } = await revokedTab(held, {
    cancel: () => Promise.reject(new ApiFailure("forbidden")),
  });
  await fireEvent.click(screen.getByRole("button", { name: "中止する" }));
  expect(await screen.findByText(REPAIR_CANCEL_REFUSED)).toBeTruthy();
  expect(screen.getByText(repairInProgress(2))).toBeTruthy();
  expect(screen.queryByText(REPAIR_CANCELLED)).toBeNull();
  expect(kit.canRestart).not.toHaveBeenCalled();
});

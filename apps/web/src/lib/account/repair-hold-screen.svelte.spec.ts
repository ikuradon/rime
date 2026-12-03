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
import { RepairRoundAbsent } from "../sync/repair-control.ts";
import { RepairUnavailable } from "../sync/repair-diagnosis.ts";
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
  REPAIR_ROUND_UNCONFIRMED,
  REPAIR_STOPPED,
  REPAIR_UNUSABLE,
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
const heldFound: RepairFound = {
  round: held,
  targetCount: 2,
  outside: true,
  held: true,
  mine: false,
};

function fakeKit(
  options: {
    begin?: () => Promise<RepairBegin>;
    cancel?: (round: LogRepairRound, operation?: string) => Promise<void>;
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
    cancel: vi.fn(
      options.cancel ?? ((_round: LogRepairRound, _operation?: string) => Promise.resolve()),
    ),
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
    discover: () =>
      Promise.resolve({ round: next, targetCount: 4, outside: true, held: false, mine: false }),
  });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await screen.findByText(repairInProgress(2));
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  // 別の通常の回になっていた。送らずに、新しい回を示す。
  expect(await screen.findByText(repairOccupied(4))).toBeTruthy();
  expect(kit.cancel).not.toHaveBeenCalled();
});

test("asks again when the cancellation inquiry changes the same round's hold status", async () => {
  const { kit, typed } = fakeKit({
    begin: () => Promise.resolve(other(heldFound)),
    discover: () => Promise.resolve({ ...heldFound, round: roundUntil(NOW + 1800), held: false }),
  });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await screen.findByText(repairInProgress(2));
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  expect(await screen.findByText(repairOccupied(2))).toBeTruthy();
  expect(kit.cancel).not.toHaveBeenCalled();
});

test("(1) a refused cancellation says so without guessing, and an unverified kit is not invited to restart", async () => {
  let refuse = true;
  const { kit, typed } = fakeKit({
    begin: () => Promise.resolve(other({ ...heldFound, outside: false })),
    discover: () => Promise.resolve({ ...heldFound, outside: false }),
    cancel: () => (refuse ? Promise.reject(new ApiFailure("forbidden", 403)) : Promise.resolve()),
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
  expect(kit.canRestart).toHaveBeenCalledExactlyOnceWith(false);
  expect(screen.queryByText(REPAIR_CANCELLED_RESTART)).toBeNull();
  expect(screen.queryByRole("button", { name: "このキットで復旧を始める" })).toBeNull();
});

test("(3) 30 minutes start at the first held observation, not when a normal round was queried", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "performance"] });
  const normal = roundUntil(NOW + 1800);
  let found: RepairFound = {
    round: normal,
    targetCount: 2,
    outside: true,
    held: false,
    mine: false,
  };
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
      Promise.resolve(
        other({ round: normal, targetCount: 2, outside: true, held: false, mine: false }),
      ),
    // 照会にサーバが読める `available` で答えた（回が無い）。
    discover: () => Promise.reject(new RepairRoundAbsent()),
  });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await settle();
  expect(screen.getByText(repairOccupied(2))).toBeTruthy();
  clock.now = normal.expires_at;
  vi.advanceTimersByTime(1000);
  await settle();
  expect(screen.getByText(REPAIR_ENDED)).toBeTruthy();
  expect(screen.getByRole("button", { name: "このキットで復旧を始める" })).toBeTruthy();
  expect(screen.queryByText(repairInProgress(2))).toBeNull();
  expect(screen.queryByText(REPAIR_ROUND_UNCONFIRMED)).toBeNull();
  expect(screen.queryByRole("button", { name: "この復旧を中止する" })).toBeNull();
  expect(kit.cancel).not.toHaveBeenCalled();
});

/** 期限の照会が終了も今の回も確かめられなかった画面（L148）。終了・新規開始・中止・交代を出さず、確かめ直しだけ。 */
function expectRecheckOnly(count: number) {
  expect(screen.getByText(REPAIR_ROUND_UNCONFIRMED)).toBeTruthy();
  // 期限の到来はサーバの時刻で確かめていないことがあるので言わない（t399 P3）。
  expect(REPAIR_ROUND_UNCONFIRMED.startsWith("この回の状態を、まだ確認できていません。")).toBe(
    true,
  );
  expect(REPAIR_ROUND_UNCONFIRMED).not.toContain("期限");
  expect(screen.getByRole("button", { name: "今の回を確かめる" })).toBeTruthy();
  expect(screen.queryByText(REPAIR_ENDED)).toBeNull();
  expect(screen.queryByText(REPAIR_STOPPED)).toBeNull();
  expect(screen.queryByText(repairOccupied(count))).toBeNull();
  expect(screen.queryByRole("button", { name: "このキットで復旧を始める" })).toBeNull();
  expect(screen.queryByRole("button", { name: "この復旧を中止する" })).toBeNull();
  expect(
    screen.queryByRole("button", { name: "この回を中止して、このキットで復旧を始める" }),
  ).toBeNull();
}

test.each([
  ["HTTP 409 (rules or head mismatch)", () => new ApiFailure("conflict", 409)],
  ["a reply that does not answer the inquiry", () => new ApiFailure("conflict")],
  ["an unreadable reply", () => new ApiFailure("invalid_response", 200)],
  ["a lost connection", () => new ApiFailure("network")],
  ["503", () => new ApiFailure("unavailable", 503)],
])(
  "(L148) a deadline inquiry that fails with %s does not say the round ended and stays recheckable",
  async (_, failure) => {
    vi.useFakeTimers({ toFake: ["setInterval", "performance"] });
    const normal = roundUntil(NOW + 1800);
    let answer: () => Promise<RepairFound> = () => Promise.reject(failure());
    const { kit, clock, typed } = fakeKit({
      begin: () =>
        Promise.resolve(
          other({ round: normal, targetCount: 2, outside: true, held: false, mine: false }),
        ),
      discover: () => answer(),
    });
    render(Repair, { kit: typed });
    await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
    await settle();
    expect(screen.getByText(repairOccupied(2))).toBeTruthy();
    clock.now = normal.expires_at;
    vi.advanceTimersByTime(1000);
    await settle();
    expectRecheckOnly(2);
    // 確かめ直しは利用者の操作だけで行う（期限の照会を毎秒繰り返さない）。
    vi.advanceTimersByTime(5000);
    await settle();
    expect(kit.discover).toHaveBeenCalledOnce();
    // もう一度失敗しても同じ段階に留まる。
    await fireEvent.click(screen.getByRole("button", { name: "今の回を確かめる" }));
    await settle();
    expect(kit.discover).toHaveBeenCalledTimes(2);
    expectRecheckOnly(2);
    // 同じ回が保留で返れば、保留の表示（保留中の中止）に進む。
    answer = () => Promise.resolve({ ...heldFound, round: normal });
    await fireEvent.click(screen.getByRole("button", { name: "今の回を確かめる" }));
    await settle();
    expect(screen.getByText(repairInProgress(2))).toBeTruthy();
    expect(screen.queryByText(REPAIR_ROUND_UNCONFIRMED)).toBeNull();
    expect(screen.getByRole("button", { name: "この復旧を中止する" })).toBeTruthy();
    expect(kit.cancel).not.toHaveBeenCalled();
  },
);

test("(L148) a recheck after an unconfirmed deadline inquiry ends the round only on `available`", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "performance"] });
  const normal = roundUntil(NOW + 1800);
  let failure: ApiFailure = new ApiFailure("conflict", 409);
  const { kit, clock, typed } = fakeKit({
    begin: () =>
      Promise.resolve(
        other({ round: normal, targetCount: 2, outside: true, held: false, mine: false }),
      ),
    discover: () => Promise.reject(failure),
  });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await settle();
  clock.now = normal.expires_at;
  vi.advanceTimersByTime(1000);
  await settle();
  expectRecheckOnly(2);
  failure = new RepairRoundAbsent();
  await fireEvent.click(screen.getByRole("button", { name: "今の回を確かめる" }));
  await settle();
  expect(screen.getByText(REPAIR_ENDED)).toBeTruthy();
  expect(screen.getByRole("button", { name: "このキットで復旧を始める" })).toBeTruthy();
  expect(screen.queryByText(REPAIR_ROUND_UNCONFIRMED)).toBeNull();
  expect(kit.cancel).not.toHaveBeenCalled();
});

test("(L148) a deadline inquiry that confirms the server's rules differ shows the update guidance, not the end", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "performance"] });
  const normal = roundUntil(NOW + 1800);
  const { kit, clock, typed } = fakeKit({
    begin: () =>
      Promise.resolve(
        other({ round: normal, targetCount: 2, outside: true, held: false, mine: false }),
      ),
    discover: () => Promise.reject(new RepairUnavailable("server_rules")),
  });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await settle();
  clock.now = normal.expires_at;
  vi.advanceTimersByTime(1000);
  await settle();
  expect(screen.getByText(REPAIR_UNUSABLE)).toBeTruthy();
  expect(screen.queryByText(REPAIR_ENDED)).toBeNull();
  expect(screen.queryByRole("button", { name: "このキットで復旧を始める" })).toBeNull();
  expect(screen.queryByRole("button", { name: "この復旧を中止する" })).toBeNull();
  expect(kit.cancel).not.toHaveBeenCalled();
});

test("(3) without evidence at the deadline the screen falls back to the generic stop", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "performance"] });
  const normal = roundUntil(NOW + 1800);
  const { clock, typed } = fakeKit({
    begin: () =>
      Promise.resolve(
        other({ round: normal, targetCount: 2, outside: true, held: false, mine: false }),
      ),
    // API の応答でない失敗（範囲を開けないなど）。
    discover: () => Promise.reject(new Error("range")),
  });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await settle();
  expect(screen.getByText(repairOccupied(2))).toBeTruthy();
  clock.now = normal.expires_at;
  vi.advanceTimersByTime(1000);
  await settle();
  expect(screen.getByText(REPAIR_STOPPED)).toBeTruthy();
  expect(screen.queryByText(REPAIR_ENDED)).toBeNull();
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
    discover: () =>
      Promise.resolve({ round: normal, targetCount: 1, outside: true, held: false, mine: false }),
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
    { round: normal, targetCount: 1, outside: true, held: false, mine: false },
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
    discover: () =>
      Promise.resolve({ round, targetCount: 1, outside: true, held: false, mine: false }),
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
      discover: () =>
        Promise.resolve({ round: next, targetCount: 4, outside: true, held: true, mine: false }),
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
    cancel: () => Promise.reject(new ApiFailure("forbidden", 403)),
  });
  await fireEvent.click(screen.getByRole("button", { name: "中止する" }));
  expect(await screen.findByText(REPAIR_CANCEL_REFUSED)).toBeTruthy();
  expect(screen.getByText(repairInProgress(2))).toBeTruthy();
  expect(screen.queryByText(REPAIR_CANCELLED)).toBeNull();
  expect(kit.canRestart).not.toHaveBeenCalled();
});

test("(t383-2 1) an unknown cancellation of an ordinary round survives its deadline, and a new round gets a new request", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "performance"] });
  const normal = roundUntil(NOW + 1800);
  const third = { ...roundUntil(NOW + 3600), repair_id: "0e".repeat(32), generation: 3 };
  let answer: () => Promise<RepairFound> = () =>
    Promise.resolve({ round: normal, targetCount: 2, outside: true, held: false, mine: false });
  let begun: RepairBegin = other({
    round: normal,
    targetCount: 2,
    outside: true,
    held: false,
    mine: false,
  });
  let cancels = 0;
  const { kit, clock, typed } = fakeKit({
    begin: () => Promise.resolve(begun),
    discover: () => answer(),
    cancel: () => {
      cancels += 1;
      return cancels === 1 ? Promise.reject(new ApiFailure("network")) : Promise.resolve();
    },
  });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await settle();
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  await settle();
  expect(screen.getByText(REPAIR_CANCEL_UNKNOWN)).toBeTruthy();
  // 期限に達しても照会し直さない（サーバでは中止済みで、照会は conflict を返す）。結果不明と再送の導線を保つ。
  answer = () => Promise.reject(new ApiFailure("conflict", 409));
  clock.now = normal.expires_at;
  vi.advanceTimersByTime(3000);
  await settle();
  expect(screen.getByText(REPAIR_CANCEL_UNKNOWN)).toBeTruthy();
  expect(screen.queryByText(REPAIR_ENDED)).toBeNull();
  expect(kit.discover).toHaveBeenCalledOnce();
  // 同じ本文と op_id の再送で、保存済みの応答（中止）を確かめて終了に進む。
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  await settle();
  expect(screen.getByText(REPAIR_ENDED)).toBeTruthy();
  expect(kit.cancel.mock.calls[1]).toEqual(kit.cancel.mock.calls[0]);
  // 新しい回（自分の第 3 世代）への中止は、新しい本文と op_id で送る。
  begun = { kind: "own", round: third, targetCount: 1, expiredKits: [], storedRevoke: false };
  answer = () =>
    Promise.resolve({ round: third, targetCount: 1, outside: true, held: false, mine: false });
  await fireEvent.click(screen.getByRole("button", { name: "このキットで復旧を始める" }));
  await settle();
  await fireEvent.click(screen.getByRole("button", { name: "中止する" }));
  await settle();
  expect(kit.cancel).toHaveBeenCalledTimes(3);
  expect(kit.cancel.mock.calls[2]?.[0]).toEqual(third);
  expect(kit.cancel.mock.calls[2]?.[1]).not.toBe(kit.cancel.mock.calls[0]?.[1]);
});

test("(t383-2 1) an inquiry already started at the deadline does not overwrite an unknown cancellation", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "performance"] });
  const normal = roundUntil(NOW + 1800);
  const same: RepairFound = {
    round: normal,
    targetCount: 2,
    outside: true,
    held: false,
    mine: false,
  };
  let release: ((cause: unknown) => void) | undefined;
  let calls = 0;
  const { clock, typed } = fakeKit({
    begin: () => Promise.resolve(other(same)),
    discover: () => {
      calls += 1;
      if (calls === 1)
        return new Promise<RepairFound>((_, reject) => {
          release = reject;
        });
      return Promise.resolve(same);
    },
    cancel: () => Promise.reject(new ApiFailure("network")),
  });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await settle();
  // 期限で照会し直し始める（応答はまだ）。
  clock.now = normal.expires_at;
  vi.advanceTimersByTime(1000);
  await settle();
  expect(calls).toBe(1);
  // その間に中止を送り、応答を失った。
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  await settle();
  expect(screen.getByText(REPAIR_CANCEL_UNKNOWN)).toBeTruthy();
  // 先に始めた照会の応答（回が無い）は、結果不明の画面を上書きしない。
  release?.(new ApiFailure("conflict", 409));
  await settle();
  expect(screen.getByText(REPAIR_CANCEL_UNKNOWN)).toBeTruthy();
  expect(screen.queryByText(REPAIR_ENDED)).toBeNull();
  expect(screen.getByRole("button", { name: "この復旧を中止する" })).toBeTruthy();
});

test("(t383-2 2) the count-only screen keeps the unknown cancellation instead of rechecking", async () => {
  const onrecheck = vi.fn();
  const { typed } = fakeKit({ cancel: () => Promise.reject(new ApiFailure("network")) });
  render(RepairPending, {
    count: 3,
    since: performance.now() - REPAIR_OVERDUE_MS,
    open: () => Promise.resolve(typed),
    onrecheck,
    onrestart: vi.fn(),
  });
  await fireEvent.click(screen.getByRole("button", { name: "中止できる回を確かめる" }));
  await fireEvent.click(await screen.findByRole("button", { name: "この復旧を中止する" }));
  expect(await screen.findByText(REPAIR_CANCEL_UNKNOWN)).toBeTruthy();
  const recheck = screen.getByRole<HTMLButtonElement>("button", { name: "もう一度確認する" });
  await vi.waitFor(() => {
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "この復旧を中止する" }).disabled,
    ).toBe(false);
  });
  // 結果不明の間は照合し直さない（同じ中止の再送の控えを失わない）。
  expect(recheck.disabled).toBe(true);
  await fireEvent.click(recheck);
  expect(onrecheck).not.toHaveBeenCalled();
});

test("(t383-2 3) the count-only screen says the cancellation was not made when the pre-send inquiry is lost", async () => {
  let calls = 0;
  const { kit, typed } = fakeKit({
    discover: () => {
      calls += 1;
      return calls === 1 ? Promise.resolve(heldFound) : Promise.reject(new ApiFailure("network"));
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
  expect(await screen.findByText(REPAIR_CANCEL_REFUSED)).toBeTruthy();
  expect(kit.cancel).not.toHaveBeenCalled();
  expect(screen.queryByText(REPAIR_CANCEL_UNKNOWN)).toBeNull();
  expect(screen.queryByText(REPAIR_CANCELLED)).toBeNull();
});

test.each([
  ["a 503 whose body says conflict", new ApiFailure("conflict", 503)],
  ["a 500 whose body says forbidden", new ApiFailure("forbidden", 500)],
  ["an error without an HTTP status", new ApiFailure("forbidden")],
])("(t383-2 4) %s is not a refusal of a held cancellation but unknown", async (_, failure) => {
  await revokedTab(held, { cancel: () => Promise.reject(failure) });
  await fireEvent.click(screen.getByRole("button", { name: "中止する" }));
  expect(await screen.findByText(REPAIR_CANCEL_UNKNOWN)).toBeTruthy();
  expect(screen.queryByText(REPAIR_CANCEL_REFUSED)).toBeNull();
  expect(screen.queryByText(REPAIR_CANCELLED)).toBeNull();
});

test.each([
  ["an explicit 403", new ApiFailure("forbidden", 403)],
  ["an explicit 409", new ApiFailure("conflict", 409)],
])("(t383-2 4) %s refuses a held cancellation", async (_, failure) => {
  await revokedTab(held, { cancel: () => Promise.reject(failure) });
  await fireEvent.click(screen.getByRole("button", { name: "中止する" }));
  expect(await screen.findByText(REPAIR_CANCEL_REFUSED)).toBeTruthy();
  expect(screen.queryByText(REPAIR_CANCEL_UNKNOWN)).toBeNull();
  expect(screen.queryByText(REPAIR_CANCELLED)).toBeNull();
});

test("(t383-2 5) another kit's ordinary round replaced after it was shown is not cancelled with the old body", async () => {
  const normal = roundUntil(NOW + 1800);
  const next = { ...roundUntil(NOW + 1800), repair_id: "0f".repeat(32), generation: 3 };
  const { kit, typed } = fakeKit({
    begin: () =>
      Promise.resolve(
        other({ round: normal, targetCount: 2, outside: true, held: false, mine: false }),
      ),
    discover: () =>
      Promise.resolve({ round: next, targetCount: 5, outside: true, held: false, mine: false }),
  });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await screen.findByText(repairOccupied(2));
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  // 照会した新しい回を示し、利用者の操作を待つ（送らない）。
  expect(await screen.findByText(repairOccupied(5))).toBeTruthy();
  expect(kit.cancel).not.toHaveBeenCalled();
});

test("(t383-2 5) another kit's ordinary round is cancelled with the body the inquiry returned", async () => {
  const normal = roundUntil(NOW + 1800);
  const requeried = { ...normal, expires_at: normal.expires_at - 30 };
  const { kit, typed } = fakeKit({
    begin: () =>
      Promise.resolve(
        other({ round: normal, targetCount: 2, outside: true, held: false, mine: false }),
      ),
    discover: () =>
      Promise.resolve({
        round: requeried,
        targetCount: 2,
        outside: true,
        held: false,
        mine: false,
      }),
  });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await screen.findByText(repairOccupied(2));
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  expect(await screen.findByText(REPAIR_ENDED)).toBeTruthy();
  expect(kit.cancel).toHaveBeenCalledExactlyOnceWith(requeried, expect.any(String));
});

/**
 * t383-3 の順序: 期限の照会を始めた後に利用者が中止し、中止の POST の応答を待つ間に、先の照会が返る。
 * その後に中止の応答を失う。
 */
async function raceDeadlineInquiry(inquiry: () => Promise<RepairFound>) {
  vi.useFakeTimers({ toFake: ["setInterval", "performance"] });
  const normal = roundUntil(NOW + 1800);
  const same: RepairFound = {
    round: normal,
    targetCount: 2,
    outside: true,
    held: false,
    mine: false,
  };
  let finishInquiry: ((value: Promise<RepairFound>) => void) | undefined;
  let loseReply: ((cause: unknown) => void) | undefined;
  let calls = 0;
  let cancels = 0;
  const { kit, clock, typed } = fakeKit({
    begin: () => Promise.resolve(other(same)),
    discover: () => {
      calls += 1;
      if (calls === 1)
        return new Promise<RepairFound>((resolve) => {
          finishInquiry = resolve;
        });
      return Promise.resolve(same);
    },
    cancel: () => {
      cancels += 1;
      if (cancels > 1) return Promise.resolve();
      return new Promise<void>((_, reject) => {
        loseReply = reject;
      });
    },
  });
  render(Repair, { kit: typed });
  await fireEvent.click(screen.getByRole("button", { name: "復旧を始める" }));
  await settle();
  // 期限で照会を始める（応答はまだ）。
  clock.now = normal.expires_at;
  vi.advanceTimersByTime(1000);
  await settle();
  // 利用者が中止する。送る直前の照会は同じ回を返し、POST を送る（応答はまだ）。
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  await settle();
  expect(kit.cancel).toHaveBeenCalledOnce();
  // POST の応答を待つ間に、先の期限の照会が返る。
  finishInquiry?.(inquiry());
  await settle();
  // 中止の応答を失う。
  loseReply?.(new ApiFailure("network"));
  await settle();
  return { kit, normal };
}

test.each([
  ["fails with conflict (no round)", () => Promise.reject(new ApiFailure("conflict", 409))],
  ["fails without evidence", () => Promise.reject(new ApiFailure("unavailable", 503))],
])(
  "(t383-3) a deadline inquiry that %s while the cancel POST is pending does not hide the unknown cancellation",
  async (_, inquiry) => {
    const { kit, normal } = await raceDeadlineInquiry(inquiry);
    expect(screen.getByText(REPAIR_CANCEL_UNKNOWN)).toBeTruthy();
    expect(screen.queryByText(REPAIR_ENDED)).toBeNull();
    expect(screen.queryByText(REPAIR_STOPPED)).toBeNull();
    // 再送の案内から、同じ本文と op_id を送り直す。
    await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
    await settle();
    expect(screen.getByText(REPAIR_ENDED)).toBeTruthy();
    expect(kit.cancel).toHaveBeenCalledTimes(2);
    expect(kit.cancel.mock.calls[0]?.[0]).toEqual(normal);
    expect(kit.cancel.mock.calls[1]).toEqual(kit.cancel.mock.calls[0]);
  },
);

test("(t383-3) a deadline inquiry that returns a new round while the cancel POST is pending does not turn the resend into a first cancellation of that round", async () => {
  const third = { ...roundUntil(NOW + 3600), repair_id: "0e".repeat(32), generation: 3 };
  const { kit, normal } = await raceDeadlineInquiry(() =>
    Promise.resolve({ round: third, targetCount: 5, outside: true, held: false, mine: false }),
  );
  // 結果不明の中止（第 2 世代）を示したまま、新しい回（第 3 世代）に移らない。
  expect(screen.getByText(REPAIR_CANCEL_UNKNOWN)).toBeTruthy();
  expect(screen.getByText(repairOccupied(2))).toBeTruthy();
  expect(screen.queryByText(repairOccupied(5))).toBeNull();
  await fireEvent.click(screen.getByRole("button", { name: "この復旧を中止する" }));
  await settle();
  // 再送は、旧い第 2 世代の同じ本文と op_id。第 3 世代を初めて中止しない。
  expect(kit.cancel).toHaveBeenCalledTimes(2);
  expect(kit.cancel.mock.calls[1]).toEqual(kit.cancel.mock.calls[0]);
  expect(kit.cancel.mock.calls[1]?.[0]).toEqual(normal);
  expect(kit.cancel.mock.calls.some(([round]) => round.generation === 3)).toBe(false);
});

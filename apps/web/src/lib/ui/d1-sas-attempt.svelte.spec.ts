// oxlint-disable import/max-dependencies -- the attempt with its errors, its texts and the real driver's types
/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- 4.3 の契約 1〜5 の順を一つずつ流す。作り物のアカウントは試行が読む所だけ */
// oxlint-disable import/max-dependencies, vitest/no-conditional-in-test, vitest/no-conditional-expect, eslint/no-await-in-loop, typescript/unbound-method -- the fake driver decides its terminal like sas-driver.ts; the R1 case walks V0 and V2 in order; env mocks are vi.fn
// D1 の照合の試行（docs/ui-s5-plan.md 2 章・8.2 の 1〜4・8〜10・13〜14）。ドライバは作り物で、`run` の呼び出しの中の
// 同期の view（2.4 の 2）と、`run` の終わり方を試験が決める。
import type { DeviceInfo, DeviceList } from "@rime/api-types";
import { afterEach, expect, test, vi } from "vite-plus/test";
import type { SasView } from "../pairing/sas-driver.ts";
import { SasFirstFailure } from "../pairing/sas-start.ts";
import { RegistrationBusy } from "../storage/index.ts";
import type { Account } from "./account-flow.ts";
import {
  closedFailure,
  sheetFailure,
  D1SasAttempt,
  runD1Sas,
  SAS_SETTLE_LIMIT_MS,
  SAS_TEXT,
  StopRequested,
  type AttemptEnv,
} from "./d1-sas-attempt.svelte.ts";
import { NOT_STARTED_TEXT, NotStarted } from "./not-started.ts";
import { sasGuard } from "./device-sheets.ts";
import { attemptAdded, type BrowserOffer } from "./qr-offer.ts";
import { SasEnded, type SasUi } from "./sas-flow.ts";

const ACCOUNT = "a".repeat(64);
const PEER = "9".repeat(64);
const PAIRS = { user: "7".repeat(64), signer: "6".repeat(64) };

function view(phase: SasView["phase"], reason?: SasView["reason"]): SasView {
  return { phase, code: undefined, emoji: undefined, reason };
}

function device(state: DeviceInfo["state"], pairs = PAIRS): DeviceInfo {
  return {
    device_key: PEER,
    name: "新しい端末",
    kind: "browser",
    state,
    created_at: 0,
    pairs: [
      { pair_id: pairs.user, purpose: "user", state: "active", device_share: "02" },
      { pair_id: pairs.signer, purpose: "signer", state: "active", device_share: "02" },
    ],
  };
}

function list(devices: DeviceInfo[], account = ACCOUNT): DeviceList {
  return { account_id: account, user_key: "1", signer_key: "2", devices };
}

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("not started");
  return value;
}

/** 作り物のドライバと試行。`reject()` は終端が無ければ同期に `aborted:cancelled` を出す（`sas-driver.ts:410-424`）。 */
function attemptWith(overrides: Partial<AttemptEnv> = {}) {
  const account = { accountId: ACCOUNT } as unknown as Account;
  let current: Account | undefined = account;
  const reads: PromiseWithResolvers<DeviceList>[] = [];
  const env: AttemptEnv = {
    read: vi.fn<AttemptEnv["read"]>(() => {
      const read = Promise.withResolvers<DeviceList>();
      reads.push(read);
      return read.promise;
    }),
    display: vi.fn<AttemptEnv["display"]>(() => Promise.resolve(true)),
    current: () => current,
    limitMs: 40,
    ...overrides,
  };
  const page = new AbortController();
  const attempt = new D1SasAttempt(account, page.signal, env);
  const result = Promise.withResolvers<void>();
  let ui: SasUi | undefined;
  let offered: ((job: BrowserOffer) => void) | undefined;
  let signal: AbortSignal | undefined;
  let decided: "verified" | "aborted" | undefined;
  /** ドライバが始まった（照合の画面）。止まると同期に `aborted:closed` を出す。 */
  let driver = false;
  const run = attempt.run((given, runSignal, onOffered) => {
    ui = given;
    signal = runSignal;
    offered = onOffered;
    runSignal.addEventListener("abort", () => {
      if (driver && decided === undefined) {
        decided = "aborted";
        given.onView(view("aborted", "closed"));
      }
    });
    return result.promise;
  });
  void run.catch(() => {});
  return {
    attempt,
    env,
    page,
    reads,
    run,
    get signal() {
      return must(signal);
    },
    setAccount(value: Account | undefined) {
      current = value;
    },
    /** 照合の画面へ（`waiting` の view、続いて controls。D1 の順）。 */
    controls(options: { decided?: boolean } = {}) {
      driver = true;
      must(ui).onView(view("waiting"));
      must(ui).onControls({
        confirm: () => Promise.resolve(),
        reject: () => {
          if (decided !== undefined || options.decided === true) return;
          decided = "aborted";
          must(ui).onView(view("aborted", "cancelled"));
        },
        remainingMs: () => 60_000,
      });
    },
    show(phase: SasView["phase"], reason?: SasView["reason"]) {
      if (phase === "verified" || phase === "aborted") decided ??= phase;
      must(ui).onView(view(phase, reason));
    },
    verified(peer: string | null = PEER) {
      this.show("verified");
      if (peer !== null) must(ui).onVerified?.(peer);
    },
    offered() {
      must(offered)({
        finish: () => Promise.resolve(),
        completed: () => Promise.resolve(false),
        pairs: PAIRS,
      });
    },
    succeed() {
      result.resolve();
    },
    fail(cause: unknown) {
      result.reject(cause);
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

test.each([
  ["missing", "中継でこの照合コードの試行を確認できませんでした。"],
  ["busy", "中継が混み合っていて、この照合を始められませんでした。"],
  ["connection", "中継との通信を完了できませんでした。"],
] as const)("the %s failure only shows a note for a confirmed return", async (reason, text) => {
  const kept = attemptWith();
  const returned = attemptWith();
  kept.fail(new SasFirstFailure(reason));
  returned.fail(new SasFirstFailure(reason, true));
  await Promise.all([kept.attempt.ran, returned.attempt.ran]);
  expect(kept.attempt.failure).toContain(text);
  expect(returned.attempt.failure).toBe(kept.attempt.failure);
  expect(kept.attempt.note).toBe("");
  expect(returned.attempt.note).toBe(SAS_TEXT.slotReturned);
});

test("stages only move forward; a waiting view after comparing keeps comparing", () => {
  const t = attemptWith();
  expect(t.attempt.stage).toBe("preparing");
  t.controls();
  t.show("comparing");
  t.show("waiting");
  expect(t.attempt.stage).toBe("comparing");
  t.show("waiting-mac");
  expect(t.attempt.stage).toBe("waiting-mac");
});

test("the guard's stage key carries the attempt id and stage; ending and ended have no guard", () => {
  const t = attemptWith();
  const before = sasGuard(t.attempt);
  expect(before?.stage).toBe(`sas:${t.attempt.id}:preparing`);
  expect(before?.title).toBe("照合を中止しますか？");
  expect(before?.body).toContain("入力した照合コードは、もう使えないことがあります。");
  t.controls();
  expect(sasGuard(t.attempt)?.stage).toBe(`sas:${t.attempt.id}:waiting`);
  expect(sasGuard(t.attempt)?.body).not.toContain("入力した照合コード");
  t.show("comparing");
  t.show("waiting-mac");
  t.verified();
  const after = sasGuard(t.attempt);
  expect(after).toMatchObject({
    stage: `sas:${t.attempt.id}:verified`,
    title: "追加を中止しますか？",
    stay: "追加を続ける",
    leave: "中止する",
    lock: true,
  });
  // Owner decision 2026-12-06: no way to close while in progress, so no "閉じる…" label and no leave-the-page prompt.
  expect(JSON.stringify(after)).not.toContain("閉じる…");
  expect(after?.away).toBeUndefined();
  t.offered();
  expect(sasGuard(t.attempt)?.stage).toBe(`sas:${t.attempt.id}:completing`);
  const other = attemptWith();
  other.controls();
  other.show("aborted", "expired");
  expect(other.attempt.stage).toBe("ending");
  expect(sasGuard(other.attempt)).toBeNull();
});

test("contract 3: a preparing stop ends run with the same reason object, so the stopped text", async () => {
  const t = attemptWith();
  t.attempt.stop();
  expect(t.signal.aborted).toBe(true);
  expect(t.signal.reason).toBeInstanceOf(StopRequested);
  t.attempt.markClosed();
  expect(t.attempt.listLine?.text).toBe(SAS_TEXT.stopping);
  t.fail(t.signal.reason);
  await t.attempt.ran;
  expect(t.attempt.listLine?.text).toBe(SAS_TEXT.stopped);
});

test("contract 3: a stop in waiting with controls rejects and receives the cancelled terminal in the call", async () => {
  const t = attemptWith();
  t.controls();
  t.attempt.stop();
  expect(t.attempt.stopRequest?.how).toBe("reject");
  expect(t.signal.aborted).toBe(false);
  expect(t.attempt.terminal).toEqual({ kind: "aborted", reason: "cancelled", byStop: true });
  t.attempt.markClosed();
  t.fail(new SasEnded("cancelled"));
  await t.attempt.ran;
  expect(t.attempt.listLine?.text).toBe(SAS_TEXT.stopped);
});

test("contract 3: a waiting stop before controls aborts; the driver's synchronous closed view is the evidence", async () => {
  const t = attemptWith();
  t.show("waiting");
  // ドライバは動いているが、controls はまだ（D1 は waiting の view が先）。
  t.controls();
  const fresh = attemptWith();
  fresh.show("waiting");
  fresh.attempt.stop();
  expect(fresh.attempt.stopRequest?.how).toBe("abort");
  fresh.attempt.markClosed();
  fresh.fail(fresh.signal.reason);
  await fresh.attempt.ran;
  expect(fresh.attempt.listLine?.text).toBe(SAS_TEXT.stopped);
});

test("contract 3: reject() that does not end in the call (already decided) is not a stop: the run's own reason", async () => {
  const t = attemptWith();
  t.controls({ decided: true });
  t.show("comparing");
  t.attempt.stop();
  expect(t.attempt.terminal).toBeUndefined();
  t.attempt.markClosed();
  t.show("aborted", "expired");
  t.fail(new SasEnded("expired"));
  await t.attempt.ran;
  expect(t.attempt.listLine?.text).toBe("10 分が過ぎました。最初からやり直してください。");
});

test.each([
  ["another AbortError (ownership lost, page lifetime)", new DOMException("lost", "AbortError")],
  ["a TimeoutError", new DOMException("late", "TimeoutError")],
  ["a different StopRequested", new StopRequested("other", "preparing")],
])(
  "contract 3: a preparing stop that ends with %s says only that it ended",
  async (_label, cause) => {
    const t = attemptWith();
    t.attempt.stop();
    t.attempt.markClosed();
    t.fail(cause);
    await t.attempt.ran;
    expect(t.attempt.listLine?.text).toBe(SAS_TEXT.endedUnattributed);
  },
);

test.each([
  [
    "closed relay",
    new SasEnded("relay-closed"),
    "中継の受け渡しが終わりました（時間切れ、または見つかりません）。新しい照合コードで最初からやり直すか、QR の招待コードで追加してください。",
  ],
  [
    "relay rejected",
    new SasEnded("relay-rejected"),
    "中継に受け付けられませんでした。最初からやり直してください。",
  ],
  [
    "a held registration lock",
    new RegistrationBusy(),
    "この端末で、別の追加や登録の準備がまだ終わっていません。終わってから、もう一度お試しください。終わらないときは、アプリを終了して開き直してください。",
  ],
])(
  "contract 3: a stop raced by %s gives that reason's closed text",
  async (_label, cause, text) => {
    const t = attemptWith();
    t.attempt.stop();
    t.attempt.markClosed();
    t.fail(cause);
    await t.attempt.ran;
    expect(t.attempt.listLine?.text).toBe(text);
  },
);

test("closed texts drop the sheet action phrase", () => {
  expect(closedFailure(new SasEnded("local-incomplete"))).not.toContain("照合画面を閉じて");
  expect(closedFailure(new SasEnded("local-incomplete"))).toBe(
    "この端末で照合を完了できませんでした。登録には進んでいません。最初からやり直してください。",
  );
  expect(closedFailure(new DOMException("x", "AbortError"))).toBeUndefined();
});

test("a comparison that the browser ended at its start is not an add with an unknown result", () => {
  expect(sheetFailure(new NotStarted())).toBe(NOT_STARTED_TEXT);
  expect(closedFailure(new NotStarted())).toBe(NOT_STARTED_TEXT);
});

test("F2: a terminal before the stop removes the guard and records no stop", async () => {
  const t = attemptWith();
  t.controls();
  t.show("aborted", "relay-closed");
  expect(sasGuard(t.attempt)).toBeNull();
  t.attempt.stop();
  expect(t.attempt.stopRequest).toBeUndefined();
  t.attempt.markClosed();
  t.fail(new SasEnded("relay-closed"));
  await t.attempt.ran;
  // 照合の前の失敗の終端の後に閉じた: 理由はシートの中だけ。
  expect(t.attempt.listLine).toBeUndefined();
  expect(t.attempt.failure).toBe("");
});

test("contract 3 → 4: a waiting-mac stop overtaken by verification says no stop and checks the list instead", async () => {
  const t = attemptWith();
  t.controls({ decided: true });
  t.show("comparing");
  t.show("waiting-mac");
  t.attempt.stop();
  t.attempt.markClosed();
  t.verified();
  // 閉じた後に照合済みへ進んだ: この端末の追加の手順を止める（照合済みの行の実行）。
  expect(t.signal.aborted).toBe(true);
  expect(t.attempt.listLine?.text).toBe(SAS_TEXT.checking);
  t.fail(new DOMException("stopped", "AbortError"));
  await t.attempt.ran;
  expect(t.env.read).toHaveBeenCalledTimes(1);
  t.reads[0]?.resolve(list([device("active")]));
  await vi.waitFor(() => {
    expect(t.attempt.recheck).toBe("peer-active");
  });
  expect(t.attempt.listLine?.text).not.toBe(SAS_TEXT.stopped);
});

test("R1: a verified close always aborts this attempt (V0 and the completing V2), and reads only after run returns", async () => {
  for (const at of ["V0", "V2"] as const) {
    const t = attemptWith();
    t.controls();
    t.show("comparing");
    t.show("waiting-mac");
    t.verified();
    if (at === "V2") t.offered();
    expect(t.attempt.stage).toBe(at === "V0" ? "verified" : "completing");
    expect(t.attempt.terminal).toEqual({ kind: "verified" });
    t.attempt.stop();
    expect(t.signal.aborted).toBe(true);
    expect(t.attempt.stage).not.toBe("ending");
    t.attempt.markClosed();
    await Promise.resolve();
    expect(t.env.read).not.toHaveBeenCalled();
    t.fail(new DOMException("stopped", "AbortError"));
    await t.attempt.ran;
    expect(t.env.read).toHaveBeenCalledTimes(1);
    t.reads[0]?.resolve(list([device("active")]));
    await vi.waitFor(() => {
      expect(t.attempt.listLine?.text).toBe(
        at === "V2" ? SAS_TEXT.addedConfirmed : SAS_TEXT.peerActive,
      );
    });
  }
});

/** 照合済みで閉じ、`run` が返った試行。 */
async function closedVerified(overrides: Partial<AttemptEnv> = {}, peer: string | null = PEER) {
  const t = attemptWith(overrides);
  t.controls();
  t.show("comparing");
  t.show("waiting-mac");
  t.verified(peer);
  t.offered();
  t.attempt.stop();
  t.attempt.markClosed();
  t.fail(new DOMException("stopped", "AbortError"));
  await t.attempt.ran;
  return t;
}

test.each([
  ["both pairs active", list([device("active")]), "added", SAS_TEXT.addedConfirmed, false],
  [
    "the same key under other pairs",
    list([device("active", { user: "5".repeat(64), signer: "4".repeat(64) })]),
    "peer-active",
    SAS_TEXT.peerActive,
    false,
  ],
  ["the device enrolling", list([device("enrolling")]), "absent", SAS_TEXT.absent, true],
  ["no such device", list([]), "absent", SAS_TEXT.absent, true],
  [
    "another account's list",
    list([device("active")], "e".repeat(64)),
    "unreadable",
    SAS_TEXT.unreadable,
    true,
  ],
] as const)(
  "contract 4: a list with %s after closing",
  async (_label, read, result, text, retry) => {
    const t = await closedVerified();
    t.reads[0]?.resolve(read);
    await vi.waitFor(() => {
      expect(t.attempt.recheck).toBe(result);
    });
    expect(t.attempt.listLine?.text).toBe(text);
    expect(t.attempt.listLine?.retry !== undefined).toBe(retry);
    // 別のアカウントの一覧では、表示のための取り直しもしない（一覧を置き換えない。R2）。
    if (result === "unreadable") expect(t.env.display).not.toHaveBeenCalled();
  },
);

test("contract 4: a failed read, or the account changing during the read, is the unreadable text with a retry", async () => {
  const t = await closedVerified();
  t.reads[0]?.reject(new Error("network"));
  await vi.waitFor(() => {
    expect(t.attempt.recheck).toBe("unreadable");
  });
  void t.attempt.check();
  t.setAccount(undefined);
  t.reads[1]?.resolve(list([device("active")]));
  await vi.waitFor(() => {
    expect(t.attempt.recheck).toBe("unreadable");
  });
  expect(t.env.display).not.toHaveBeenCalled();
});

test("11.2: when only the display refresh answers for another account, it says neither added nor replaces the list", async () => {
  const display = vi.fn<AttemptEnv["display"]>(() => Promise.resolve(false));
  const t = await closedVerified({ display });
  t.reads[0]?.resolve(list([device("active")]));
  await vi.waitFor(() => {
    expect(t.attempt.recheck).toBe("unreadable");
  });
  expect(display).toHaveBeenCalledTimes(1);
  expect(t.attempt.listLine?.text).toBe(SAS_TEXT.unreadable);
});

test("contract 4: closing between the verified view and the key gives the key-less text and reads nothing", async () => {
  const t = await closedVerified({}, null);
  expect(t.attempt.recheck).toBe("no-peer");
  expect(t.attempt.listLine).toEqual({ text: SAS_TEXT.noPeer, tone: "notice" });
  expect(t.env.read).not.toHaveBeenCalled();
});

test("F3: rechecks are serial and only the last one started is taken", async () => {
  const t = await closedVerified();
  void t.attempt.check();
  expect(t.env.read).toHaveBeenCalledTimes(1);
  t.reads[0]?.resolve(list([]));
  await vi.waitFor(() => {
    expect(t.attempt.recheck).toBe("absent");
  });
  void t.attempt.check();
  expect(t.attempt.listLine?.text).toBe(SAS_TEXT.checking);
  t.reads[1]?.resolve(list([device("active")]));
  await vi.waitFor(() => {
    expect(t.attempt.recheck).toBe("added");
  });
});

test("2.7: past the limit only the text changes; the stop is settled again when run returns", async () => {
  const t = attemptWith({ limitMs: 20 });
  t.attempt.stop();
  t.attempt.markClosed();
  await vi.waitFor(() => {
    expect(t.attempt.listLine?.text).toBe(SAS_TEXT.stopOverdue);
  });
  expect(t.attempt.running).toBe(true);
  t.fail(t.signal.reason);
  await t.attempt.ran;
  expect(t.attempt.listLine?.text).toBe(SAS_TEXT.stopped);

  const verified = attemptWith({ limitMs: 20 });
  verified.controls();
  verified.show("comparing");
  verified.show("waiting-mac");
  verified.verified();
  verified.attempt.stop();
  verified.attempt.markClosed();
  await vi.waitFor(() => {
    expect(verified.attempt.listLine?.text).toBe(SAS_TEXT.checkOverdue);
  });
  expect(verified.env.read).not.toHaveBeenCalled();
});

test("success: run returning is the added text, once the sheet closes", async () => {
  const t = attemptWith();
  t.controls();
  t.show("comparing");
  t.show("waiting-mac");
  t.verified();
  t.offered();
  expect(t.attempt.pairs).toEqual(PAIRS);
  expect(t.attempt.peer).toBe(PEER);
  t.succeed();
  await t.attempt.ran;
  expect(t.attempt.added).toBe(true);
  expect(t.attempt.stage).toBe("ended");
  expect(t.attempt.listLine).toBeUndefined();
  t.attempt.markClosed();
  expect(t.attempt.listLine).toEqual({ text: SAS_TEXT.added, tone: "success" });
  expect(t.env.read).not.toHaveBeenCalled();
});

test("the different-and-cancel button rejects without a stop record (the one exception)", () => {
  const t = attemptWith();
  t.controls();
  t.show("comparing");
  t.attempt.different();
  expect(t.attempt.stopRequest).toBeUndefined();
  expect(t.attempt.stage).toBe("ending");
  expect(t.attempt.view?.reason).toBe("cancelled");
});

test("a second stop and a stop after the page lifetime ended do nothing", () => {
  const t = attemptWith();
  t.page.abort();
  t.attempt.stop();
  expect(t.attempt.stopRequest).toBeUndefined();
  const u = attemptWith();
  u.attempt.stop();
  const first = u.attempt.stopRequest;
  u.attempt.stop();
  expect(u.attempt.stopRequest).toBe(first);
});

test("attemptAdded: purpose and id both, the retained user pair, and the account", () => {
  const scope = { account: ACCOUNT, peer: PEER };
  expect(attemptAdded(list([device("active")]), scope, PAIRS)).toBe("added");
  expect(
    attemptAdded(list([device("active")]), scope, { user: PAIRS.signer, signer: PAIRS.user }),
  ).toBe("peer-active");
  expect(
    attemptAdded(list([device("active")]), scope, { user: PAIRS.user, signer: "3".repeat(64) }),
  ).toBe("peer-active");
  // oxlint-disable-next-line unicorn/no-useless-undefined -- an attempt closed before `offerSas` returned has no pairs
  expect(attemptAdded(list([device("active")]), scope, undefined)).toBe("peer-active");
  expect(attemptAdded(list([device("enrolling")]), scope, PAIRS)).toBe("absent");
  expect(attemptAdded(list([]), scope, PAIRS)).toBe("absent");
  expect(attemptAdded(list([device("active")], "e".repeat(64)), scope, PAIRS)).toBe("mismatch");
});

test("runD1Sas: a completed check after the attempt stopped is not a success; finish() always runs", async () => {
  const controller = new AbortController();
  const finish = vi.fn<() => Promise<void>>(() => Promise.resolve());
  const job: BrowserOffer = {
    finish,
    completed: () => {
      controller.abort();
      return Promise.resolve(true);
    },
  };
  const offered = vi.fn<(job: BrowserOffer) => void>();
  const outcome = runD1Sas(
    { accountId: ACCOUNT } as unknown as Account,
    "ab".repeat(16),
    "端末",
    { offerSas: () => Promise.resolve(job), pollMs: 1 },
    { onView: () => {}, onControls: () => {} },
    controller.signal,
    offered,
  );
  await expect(outcome).rejects.toMatchObject({ name: "AbortError" });
  expect(offered).toHaveBeenCalledWith(job);
  expect(finish).toHaveBeenCalledTimes(1);
});

test("fix 1 F1: closing while the lease is still being released turns an observed completion into the list check", async () => {
  const controller = new AbortController();
  const released = Promise.withResolvers<void>();
  const releasing = Promise.withResolvers<void>();
  const job: BrowserOffer = {
    finish: () => {
      releasing.resolve();
      return released.promise;
    },
    completed: () => Promise.resolve(true),
  };
  const outcome = runD1Sas(
    { accountId: ACCOUNT } as unknown as Account,
    "ab".repeat(16),
    "端末",
    { offerSas: () => Promise.resolve(job), pollMs: 1 },
    { onView: () => {}, onControls: () => {} },
    controller.signal,
    () => {},
  );
  // 確かめは真で、解放（`finish()`）を待っている間に閉じた。
  await releasing.promise;
  controller.abort();
  released.resolve();
  await expect(outcome).rejects.toMatchObject({ name: "AbortError" });
});

test("fix 1 F1: in the attempt, the same order reads the list after the release instead of saying added", async () => {
  const t = attemptWith();
  t.controls();
  t.show("comparing");
  t.show("waiting-mac");
  t.verified();
  t.offered();
  t.attempt.stop();
  t.attempt.markClosed();
  // 解放の前に観測した成功は、閉じた試行の証拠にならない: `run` は例外で返る。
  t.fail(new DOMException("closed while releasing", "AbortError"));
  await t.attempt.ran;
  expect(t.attempt.added).toBe(false);
  expect(t.env.read).toHaveBeenCalledTimes(1);
});

test("fix 1 F2: a retired attempt neither starts the display refresh nor keeps its read result", async () => {
  const t = await closedVerified();
  t.attempt.retire();
  t.reads[0]?.resolve(list([device("active")]));
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(t.env.display).not.toHaveBeenCalled();
  expect(t.attempt.recheck).toBe("checking");
});

test("fix 1 F2: an attempt retired during the display refresh hands a live check that turns false", async () => {
  const started = Promise.withResolvers<() => boolean>();
  const finish = Promise.withResolvers<boolean>();
  const t = await closedVerified({
    display: (_account, live) => {
      started.resolve(live);
      return finish.promise;
    },
  });
  t.reads[0]?.resolve(list([device("active")]));
  const live = await started.promise;
  expect(live()).toBe(true);
  t.attempt.retire();
  expect(live()).toBe(false);
  expect(t.attempt.live).toBe(false);
  finish.resolve(false);
  await Promise.resolve();
  expect(t.attempt.recheck).toBe("checking");
});

test("fix 1 F2: the page lifetime ending retires the attempt too", () => {
  const t = attemptWith();
  expect(t.attempt.live).toBe(true);
  t.page.abort();
  expect(t.attempt.live).toBe(false);
});

// Owner decision 2026-12-06 (docs/ui-sheets.md 4.1): while the addition continues the sheet cannot be closed; only 中止する
// leaves, and it does not close the sheet until the stop is confirmed or the bound passes.
function verifiedAttempt(overrides: Partial<AttemptEnv> = {}) {
  const t = attemptWith(overrides);
  t.controls();
  t.show("comparing");
  t.show("waiting-mac");
  t.verified();
  return t;
}

test("in progress: the guard locks the sheet; stopping keeps the lock under a new stage until the stop is confirmed", async () => {
  const t = verifiedAttempt();
  expect(sasGuard(t.attempt)).toMatchObject({ lock: true, stage: `sas:${t.attempt.id}:verified` });
  t.attempt.stop();
  expect(t.attempt.stopping).toBe(true);
  const stopping = sasGuard(t.attempt);
  expect(stopping).toMatchObject({
    lock: true,
    stage: `sas:${t.attempt.id}:verified:stopping`,
    reason: "追加の手順を止めています。終わるまで閉じられません。",
  });
  // The abort is local: run returns with the reason object, the stage ends and the lock is released.
  t.fail(t.signal.reason);
  await t.attempt.ran;
  expect(t.attempt.stage).toBe("ended");
  expect(sasGuard(t.attempt)).toBeNull();
  expect(t.attempt.failure).toBe(SAS_TEXT.stoppedAfterVerified);
  expect(t.attempt.stopOverdue).toBe(false);
});

test("escape hatch: if run does not return within the bound after a stop, the lock is released and only what was verified is said", async () => {
  vi.useFakeTimers();
  // The bound is the settle limit of the flow (SAS_SETTLE_LIMIT_MS, 20 s), which is what the page uses.
  const t = verifiedAttempt({ limitMs: SAS_SETTLE_LIMIT_MS });
  t.attempt.stop();
  expect(sasGuard(t.attempt)?.lock).toBe(true);
  await vi.advanceTimersByTimeAsync(SAS_SETTLE_LIMIT_MS - 1);
  expect(t.attempt.stopOverdue).toBe(false);
  expect(sasGuard(t.attempt)?.lock).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(t.attempt.stopOverdue).toBe(true);
  expect(t.attempt.running).toBe(true);
  expect(sasGuard(t.attempt)).toBeNull();
  expect(SAS_TEXT.stopUnconfirmed).not.toMatch(/ネットワーク(?:が|は)(?:切れ|ありません|落ち)/u);
  // Closing from the escape hatch settles like any close of a verified attempt: nothing is claimed beyond "not confirmed".
  t.attempt.markClosed();
  expect(t.attempt.listLine?.text).toBe(SAS_TEXT.checking);
  t.fail(t.signal.reason);
  await t.attempt.ran;
});

test("a stop that returns before the bound never raises the escape hatch", async () => {
  vi.useFakeTimers();
  const t = verifiedAttempt({ limitMs: 50 });
  t.attempt.stop();
  t.fail(t.signal.reason);
  await t.attempt.ran;
  await vi.advanceTimersByTimeAsync(200);
  expect(t.attempt.stopOverdue).toBe(false);
});

test("a network failure while the addition continues ends the stage and gives the close back", async () => {
  const t = verifiedAttempt();
  expect(sasGuard(t.attempt)?.lock).toBe(true);
  t.fail(new TypeError("network"));
  await t.attempt.ran;
  expect(sasGuard(t.attempt)).toBeNull();
  expect(t.attempt.failure).not.toBe("");
  expect(t.attempt.stopping).toBe(false);
});

test("completion releases the lock and keeps the added text", async () => {
  const t = verifiedAttempt();
  t.offered();
  expect(sasGuard(t.attempt)?.lock).toBe(true);
  t.succeed();
  await t.attempt.ran;
  expect(t.attempt.added).toBe(true);
  expect(sasGuard(t.attempt)).toBeNull();
});

test("stages before verified keep the stop-and-close confirm without the lock", () => {
  const t = attemptWith();
  t.controls();
  expect(sasGuard(t.attempt)?.lock).toBeUndefined();
  expect(sasGuard(t.attempt)?.closeLabel).toBe("中止");
});

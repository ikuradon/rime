/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, import/max-dependencies -- each case walks the real D1 flow and the real relay through one fixed scenario and records its counts */
// oxlint-disable vitest/no-conditional-in-test, vitest/expect-expect -- the transport classifies and holds specific HTTP steps; `expectNotAbove` asserts each scenario
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { devices } from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  type DeviceServer,
} from "../account/integration-support.ts";
import type { SasView } from "../pairing/sas-driver.ts";
import { freshFactory, tab } from "../storage/test-support.ts";
import type { Account } from "./account-flow.ts";
import { D1SasAttempt, runD1Sas, SAS_TEXT, type AttemptEnv } from "./d1-sas-attempt.svelte.ts";
import { sasGuard } from "./device-sheets.ts";
import { browser, registerOwner, required, stubStorage } from "./flow-support.ts";
import type { BrowserOffer } from "./qr-offer.ts";
import { SAS_FLOW_BASELINE, type FlowPoint } from "./sas-baseline-values.ts";
import { offerSas, type SasControls } from "./sas-flow.ts";
import {
  activated,
  atRecord,
  clock,
  counts,
  firstRead,
  isStart,
  observed,
  peerState,
  randomSid,
  receiver,
  records,
  type Observed,
  type Sent,
} from "./sas-integration/integration-support.ts";
import { REGISTRATION_BUSY_TEXT } from "./registration-busy.ts";
import { sleep } from "./time.ts";

/*
 * UI-S5b: SAS のシートの新しい経路（docs/ui-s5-plan.md 8.3 の `sas-stop.integration.spec.ts`、6.3 の S5 のゲート）。
 *
 * 本物の試行（`D1SasAttempt`）と試行の処理（`runD1Sas`。ページと同じ関数）を、本物の `offerSas`・実 WASM・実サーバで、
 * S5a の基準（`sas-baseline.integration.spec.ts`）と同じ観測の点（P0〜V2）と数え方（`sas-integration/integration-support.ts`）で
 * 止める。止め方だけが S5b の経路（確かめの窓で決めたガードの `stop` → シートが閉じる → 精算）に替わる（L125 の 2）。
 *
 * 比べるもの（L125 の 1: 要求の数は流れの側で比べる）: 記録・中継・中止の通知・登録の開始・持ち分の送り・後片付けの
 * 数と `finish()` の数が、S5a の値（`SAS_FLOW_BASELINE`）以下。照合の前の止めでは登録の要求が 0（6.3 の S5 のゲート）。
 * 閉じた後の文は 2.4・2.5 の表のどれか。
 */

const NAME = "SAS 停止の端末";

let server: DeviceServer;
let invites = 0;
beforeEach(async () => {
  stubStorage();
  invites = 0;
  if (available) server = await launchDeviceServer(2);
}, 20_000);
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (available) await server?.close();
});

async function donor(factory?: IDBFactory) {
  const net = observed(server);
  const base = await browser(server, net.transport);
  const rt = factory === undefined ? base : { ...base, db: tab(factory) };
  if (factory !== undefined) base.db.close();
  const owner = await registerOwner(server, invites, rt);
  invites += 1;
  net.sent.splice(0);
  return { owner, net };
}

function close(owner: Account): void {
  owner.key.free();
  owner.rt.db.close();
}

/** ページの試行（`+page.svelte` の `startSas` と同じ組み立て。`completed()` の間隔だけ 100 ミリ秒）。 */
function d1Attempt(owner: Account, sid: string, env: Partial<AttemptEnv> = {}) {
  const page = new AbortController();
  const views: SasView[] = [];
  const controlled = Promise.withResolvers<void>();
  const phases = new Map<string, PromiseWithResolvers<void>>();
  const reachedPhase = (phase: string) => {
    let entry = phases.get(phase);
    if (entry === undefined) {
      entry = Promise.withResolvers<void>();
      phases.set(phase, entry);
    }
    return entry;
  };
  let job: BrowserOffer | undefined;
  let completedCalls = 0;
  let finishCalls = 0;
  let controls: SasControls | undefined;
  const attempt = new D1SasAttempt(owner, page.signal, {
    read: (account) => devices(account.api),
    display: () => Promise.resolve(true),
    current: () => owner,
    limitMs: 60_000,
    ...env,
  });
  void attempt.run((ui, signal, offered) =>
    runD1Sas(
      owner,
      sid,
      NAME,
      {
        offerSas: async (...args) => {
          const offer = await offerSas(...args);
          return {
            ...offer,
            completed: () => {
              completedCalls += 1;
              return offer.completed();
            },
            finish: () => {
              finishCalls += 1;
              return offer.finish();
            },
          };
        },
        pollMs: 100,
      },
      {
        ...ui,
        onView(view) {
          views.push(view);
          ui.onView(view);
          reachedPhase(view.phase).resolve();
        },
        onControls(value) {
          controls = value;
          ui.onControls(value);
          controlled.resolve();
        },
        sleep: (_ms, wait) => sleep(100, wait),
      },
      signal,
      (offer) => {
        job = offer;
        offered(offer);
      },
    ),
  );
  return {
    attempt,
    views,
    controlled: controlled.promise,
    reached: (phase: SasView["phase"]) => reachedPhase(phase).promise,
    job: () => job,
    calls: () => ({ completedCalls, finishCalls }),
    match: () => required(controls, "D1 controls").confirm(),
    /** 確かめの窓で止めると決め、シートが閉じる（ガードの `stop` → 閉じる確定。2.2・2.7）。 */
    stopAndClose() {
      const guard = required(sasGuard(attempt) ?? undefined, "a guard while comparing");
      guard.stop?.();
      attempt.markClosed();
    },
  };
}

type D1Attempt = ReturnType<typeof d1Attempt>;

interface Measured {
  text: string | undefined;
  records: number;
  relay: boolean;
  relayCancel: number;
  starts: number;
  contributions: number;
  cleanup: number;
  finishCalls: number;
  signal: boolean;
  peer: string;
}

async function measure(
  owner: Account,
  net: Observed,
  d1: D1Attempt,
  peer?: string,
): Promise<Measured> {
  await d1.attempt.ran;
  await vi.waitFor(() => {
    expect(d1.attempt.recheck).not.toBe("checking");
  });
  return {
    text: d1.attempt.listLine?.text,
    records: await records(owner.rt),
    ...counts(net.sent),
    finishCalls: d1.calls().finishCalls,
    signal: d1.attempt.signal.aborted,
    peer: await peerState(owner, peer),
  };
}

/** 各数が S5a の基準以下（要求を一つも増やさない）。中継へ届けていなければ、S5b でも届けない。 */
function expectNotAbove(point: FlowPoint, actual: Measured): void {
  if (process.env["RIME_SAS_BASELINE_PRINT"] === "1")
    // oxlint-disable-next-line eslint/no-console -- measuring the S5b counts
    console.log(`S5B ${point} ${JSON.stringify(actual)}`);
  const before = SAS_FLOW_BASELINE[point];
  for (const key of [
    "records",
    "relayCancel",
    "starts",
    "contributions",
    "cleanup",
    "finishCalls",
  ] as const)
    expect(actual[key], `${point} ${key}`).toBeLessThanOrEqual(before[key]);
  expect(actual.relay && !before.relay, `${point} relay`).toBe(false);
}

test.skipIf(!available)(
  "N1 one matched comparison adds the device: the attempt's success, with the S5a counts",
  async () => {
    const { owner, net } = await donor();
    const rt = await browser(server);
    const d2 = receiver(rt);
    try {
      const sid = await d2.code;
      const d1 = d1Attempt(owner, sid);
      await Promise.all([d1.reached("comparing"), d2.ready]);
      await d1.match();
      await d2.confirm();
      const joined = required(await d2.join, "verified receiver");
      const active = await activated(rt, joined.attempt);
      const peer = active.account.key.publicKey;
      await d1.attempt.ran;
      expect(d1.attempt.added).toBe(true);
      expect(d1.attempt.peer).toBe(peer);
      expect(d1.attempt.pairs).toEqual({
        user: active.account.identity.user.pairId,
        signer: active.account.identity.signer.pairId,
      });
      d1.attempt.markClosed();
      const measured = await measure(owner, net, d1, peer);
      expect(measured.text).toBe(SAS_TEXT.added);
      expectNotAbove("N1", measured);
      expect(measured).toMatchObject({ starts: 2, contributions: 2, cleanup: 0, peer: "active" });
      active.account.key.free();
      joined.attempt.free();
    } finally {
      await d2.close();
      close(owner);
      rt.db.close();
    }
  },
  40_000,
);

test.skipIf(!available).each([
  ["N2a-P0", "P0"],
  ["N2a-P1", "P1"],
  ["N2b-P2-clock", "P2-clock"],
  ["N2b-P2-relay", "P2-relay"],
] as const)(
  "%s a preparing stop through the confirm window sends no registration request and says it stopped",
  async (point, where) => {
    const { owner, net } = await donor();
    try {
      let d1: D1Attempt | undefined;
      if (where === "P0") {
        d1 = d1Attempt(owner, randomSid());
        d1.stopAndClose();
      } else if (where === "P1") {
        atRecord(() => {
          d1?.stopAndClose();
        });
        d1 = d1Attempt(owner, randomSid());
      } else {
        const held = net.hold(where === "P2-clock" ? clock : firstRead);
        d1 = d1Attempt(owner, randomSid());
        await held.reached;
        d1.stopAndClose();
        held.release();
      }
      const measured = await measure(owner, net, d1);
      expect(d1.attempt.stopRequest?.how).toBe("abort");
      expect(measured.text).toBe(SAS_TEXT.stopped);
      expect(measured.starts).toBe(0);
      expectNotAbove(point, measured);
    } finally {
      close(owner);
    }
  },
  30_000,
);

async function compared(
  hold?: (net: Observed) => { reached: Promise<Sent>; release(): void },
  env: Partial<AttemptEnv> = {},
) {
  const { owner, net } = await donor();
  const rt = await browser(server);
  const d2 = receiver(rt);
  const sid = await d2.code;
  const gate = hold?.(net);
  const d1 = d1Attempt(owner, sid, env);
  return { owner, net, rt, d2, d1, gate };
}

test.skipIf(!available)(
  "N3 a waiting stop (controls) rejects: one cancel notice, no registration request, the stopped text",
  async () => {
    const { owner, net, rt, d2, d1, gate } = await compared((n) => n.hold(firstRead));
    try {
      const held = required(gate, "held read");
      await held.reached;
      const second = net.hold(firstRead);
      held.release();
      await d1.controlled;
      await second.reached;
      expect(d1.attempt.stage).toBe("waiting");
      d1.stopAndClose();
      expect(d1.attempt.stopRequest?.how).toBe("reject");
      expect(d1.attempt.terminal).toEqual({ kind: "aborted", reason: "cancelled", byStop: true });
      second.release();
      const measured = await measure(owner, net, d1);
      expect(measured.text).toBe(SAS_TEXT.stopped);
      expectNotAbove("N3", measured);
      expect(measured).toMatchObject({ relayCancel: 1, starts: 0 });
    } finally {
      await d2.close();
      close(owner);
      rt.db.close();
    }
  },
  30_000,
);

test.skipIf(!available)(
  "N4 the different-and-cancel button rejects without the window: the same counts, the reason in the sheet",
  async () => {
    const { owner, net, rt, d2, d1 } = await compared();
    try {
      await Promise.all([d1.reached("comparing"), d2.ready]);
      d1.attempt.different();
      await d1.attempt.ran;
      expect(d1.attempt.stopRequest).toBeUndefined();
      expect(d1.attempt.view).toMatchObject({ phase: "aborted", reason: "cancelled" });
      d1.attempt.markClosed();
      const measured = await measure(owner, net, d1);
      expect(measured.text).toBeUndefined();
      expectNotAbove("N4", measured);
    } finally {
      await d2.close();
      close(owner);
      rt.db.close();
    }
  },
  30_000,
);

test.skipIf(!available)(
  "N5 a waiting-mac stop: no registration request, the stopped text",
  async () => {
    const { owner, net, rt, d2, d1 } = await compared();
    try {
      await Promise.all([d1.reached("comparing"), d2.ready]);
      await d1.match();
      expect(d1.attempt.stage).toBe("waiting-mac");
      d1.stopAndClose();
      const measured = await measure(owner, net, d1);
      expect(measured.text).toBe(SAS_TEXT.stopped);
      expect(measured.starts).toBe(0);
      expectNotAbove("N5", measured);
    } finally {
      await d2.close();
      close(owner);
      rt.db.close();
    }
  },
  30_000,
);

test.skipIf(!available).each([
  ["N6a-V0", "V0"],
  ["N6b-V1", "V1"],
  ["N6c-V2", "V2"],
] as const)(
  "%s a verified close aborts this attempt (R1) and checks the list read after run returns",
  async (point, where) => {
    const { owner, net, rt, d2, d1 } = await compared();
    let peer: string | undefined;
    try {
      await Promise.all([d1.reached("comparing"), d2.ready]);
      let held: { reached: Promise<Sent>; release(): void };
      let other: { reached: Promise<Sent>; release(): void } | undefined;
      if (where === "V0") held = net.hold(clock);
      else if (where === "V1") {
        held = net.hold(isStart, "response");
        other = net.hold(isStart);
      } else
        held = net.hold(
          (entry) =>
            entry.method === "GET" && entry.path === "/v1/devices" && d1.job() !== undefined,
        );
      await d1.match();
      await d2.confirm();
      const joined = required(await d2.join, "verified receiver");
      peer = joined.attempt.key.publicKey;
      await held.reached;
      if (other !== undefined) await Promise.race([other.reached, sleep(5000)]);
      expect(d1.attempt.stage).toBe(where === "V2" ? "completing" : "verified");
      expect(d1.attempt.terminal).toEqual({ kind: "verified" });
      const atStop = {
        issued: net.sent.filter((entry) => isStart(entry)).length,
        forwarded: net.sent.filter((entry) => isStart(entry) && entry.forwarded).length,
      };
      const reads = net.sent.filter(
        (entry) => entry.method === "GET" && entry.path === "/v1/devices",
      ).length;
      d1.stopAndClose();
      expect(d1.attempt.signal.aborted).toBe(true);
      held.release();
      other?.release();
      await d1.attempt.ran;
      // 読み直しは `run` が返った後（シートは閉じている）。
      expect(d1.attempt.running).toBe(false);
      const measured = await measure(owner, net, d1, peer);
      expect(
        net.sent.filter((entry) => entry.method === "GET" && entry.path === "/v1/devices").length,
      ).toBeGreaterThan(reads);
      expect([SAS_TEXT.absent, SAS_TEXT.peerActive, SAS_TEXT.addedConfirmed]).toContain(
        measured.text,
      );
      expect(measured.text).not.toBe(SAS_TEXT.stopped);
      expectNotAbove(point, measured);
      const before = required(SAS_FLOW_BASELINE[point].atStop, "S5a atStop");
      expect(atStop.forwarded).toBeLessThanOrEqual(before.forwarded);
      expect(atStop.issued).toBeLessThanOrEqual(before.issued);
    } finally {
      await d2.close();
      close(owner);
      rt.db.close();
    }
  },
  40_000,
);

test.skipIf(!available)(
  "R2: a verified close whose read answers for another account says it could not read, and does not refresh the display",
  async () => {
    const display = vi.fn<AttemptEnv["display"]>(() => Promise.resolve(true));
    const { owner, net, rt, d2, d1 } = await compared(undefined, { display });
    try {
      await Promise.all([d1.reached("comparing"), d2.ready]);
      await d1.match();
      await d2.confirm();
      await d2.join;
      await d1.reached("verified");
      net.alterAccount(true);
      d1.stopAndClose();
      const measured = await measure(owner, net, d1);
      net.alterAccount(false);
      expect(measured.text).toBe(SAS_TEXT.unreadable);
      expect(display).not.toHaveBeenCalled();
    } finally {
      await d2.close();
      close(owner);
      rt.db.close();
    }
  },
  40_000,
);

test.skipIf(!available)(
  "a second document is refused by the lease before any request; the first attempt's stop is the stopped text",
  async () => {
    const factory = freshFactory();
    const { owner, net } = await donor(factory);
    const rt = await browser(server);
    const d2 = receiver(rt);
    const laterNet = observed(server);
    const later: Account = {
      ...owner,
      api: server.signed(owner.key, laterNet.transport),
      rt: { ...owner.rt, db: tab(factory), transport: laterNet.transport },
    };
    try {
      const sid = await d2.code;
      const first = d1Attempt(owner, sid);
      await first.controlled;
      const second = d1Attempt(later, sid);
      await second.attempt.ran;
      expect(second.attempt.failure).toBe(REGISTRATION_BUSY_TEXT);
      expect(laterNet.sent).toHaveLength(0);
      first.stopAndClose();
      const measured = await measure(owner, net, first);
      expect(measured.text).toBe(SAS_TEXT.stopped);
      expectNotAbove("N10", measured);
    } finally {
      await d2.close();
      later.rt.db.close();
      close(owner);
      rt.db.close();
    }
  },
  40_000,
);

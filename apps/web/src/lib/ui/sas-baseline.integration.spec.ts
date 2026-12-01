/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, import/max-dependencies -- each case walks the real D1 flow and the real relay through one fixed scenario and records its counts */
// oxlint-disable vitest/no-conditional-in-test, vitest/expect-expect -- the transport classifies and holds specific HTTP steps; `expectBaseline` asserts each scenario
import type { DeviceList } from "@rime/api-types";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { devices } from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "../account/integration-support.ts";
import { isRecord } from "../api/error.ts";
import { ApiFailure } from "../api/index.ts";
import type { SasView } from "../pairing/sas-driver.ts";
import { RegistrationBusy, SasStartRejected } from "../storage/index.ts";
import { freshFactory, rawGet, tab } from "../storage/test-support.ts";
import type { Account } from "./account-flow.ts";
import { pollJoining } from "./device-flow.ts";
import { browser, registerOwner, required, stubStorage } from "./flow-support.ts";
import type { BrowserOffer } from "./qr-offer.ts";
import type { Runtime } from "./runtime.ts";
import {
  SAS_CHECKS,
  SAS_FLOW_BASELINE,
  type FlowNumbers,
  type FlowObserved,
  type FlowPoint,
} from "./sas-baseline-values.ts";
import { joinSas, offerSas, SasEnded, type SasControls, type SasUi } from "./sas-flow.ts";
import { sleep } from "./time.ts";

/*
 * UI-S5a: SAS のシートの退行なしの基準（docs/ui-s5-plan.md 4.1・8.3・11.2 の S5a。UI-S6a の基準と同じ形）。
 *
 * main の `/devices` の D1 の照合（`+page.svelte` の `runSas` と、照合の部品 `SasSession.svelte` の止め方）を、本物の
 * 流れ（`offerSas`）・実 WASM・実サーバで、止める位置（観測の点 P0〜V2）と操作ごとの固定したシナリオにして、main の
 * 値（`sas-baseline-values.ts`）を記録する。S5a は製品を変えないので、ここで通る値が main の値。S5b はこの試験を、
 * 4.1 の「S5 で変わる」行（N2a・N2b・N3・N6a〜c・N7・N8）の操作の経路と文のほかは変えずに通す（数は基準以下）。
 *
 * ページの側（画面の文・呼び出しの数・ガード・再読み込み・タブ・リンク・R1c）は `e2e/devices-sas-regression.spec.ts`。
 *
 * `d1Page` は、main のページの手順をそのまま写したもの（S5b では、この写しを試行 `D1SasAttempt` に替えてよい。比べる
 * のは数）:
 * - 試行の signal は `AbortSignal.any([ページの寿命, 部品の local])`（`SasSession.svelte:59`）。
 * - 「中止する」: 準備中（`view` が無い）は `local.abort()`（`SasSession.svelte:105`）。照合の画面では
 *   `controls` があり段階が `verified` でなければ `controls.reject()`、それ以外は `local.abort()`（`:88-91`）。
 * - 「違う・中止」は `controls.reject()`（`:99`）。「同じ」は `controls.confirm()`（`:84-86`）。
 * - `runSas`（`+page.svelte:396-422`）: `offerSas` → `completed()` の確かめを繰り返す（ページは 3 秒ごと。ここでは
 *   100 ミリ秒）→ 必ず `finish()`。
 * - 終わり方の分け方は `SasSession.svelte:35-56` の `failure()` の順（`local` が止まっていれば「この端末で追加の待機を
 *   中止しました。」、`SasEnded` は照合の画面の理由の文）。
 *
 * 照合する項目（`FlowObserved`）:
 * - records: D1 の照合の記録（`recordSasStart` が確定した、1 日の枠の数）。
 * - relay: D1 が中継（`/v1/pairings/…`）へ実際に送った要求の有無。中継の読み取りの回数は時間で変わるので、数えない。
 * - relayCancel: 中止の通知（中継への `cancel` の POST）の数。
 * - starts: 登録の開始の要求（`POST /v1/enrollments`。user と signer）の数。サーバへ届けたものだけ。
 * - contributions: 持ち分の送り（`reshare_contribution`）の数。
 * - cleanup: 後片付けの要求（`{"step":"cancel"}` など、試行の後の取り消し）の数。
 * - outcome: 終わり方（上の分け方）。signal: 試行の signal が止まったか。peer: サーバの一覧の、相手の端末の状態。
 */

const NAME = "SAS 基準の端末";

// シナリオごとに新しいサーバ（中継の速さの上限や枠を、前のシナリオと分ける）。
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

function nextInvite(): number {
  const used = invites;
  invites += 1;
  return used;
}

/** 相手の端末（D2）が有効になるまで、新しい端末の確かめ（`pollJoining`）を繰り返す。 */
async function activated(rt: Runtime, attempt: Parameters<typeof pollJoining>[1]) {
  for (let tries = 0; tries < 100; tries += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- the new device's poll
    const joined = await pollJoining(rt, attempt);
    if (joined !== null) return joined;
    // oxlint-disable-next-line eslint/no-await-in-loop -- the new device's poll
    await sleep(100);
  }
  throw new Error("expected an active receiver");
}

/** S5b の「止めた要求ごとの理由の物」（docs/ui-s5-plan.md 2.4 の `StopRequested`）の代わり。同じ realm の Error の子。 */
class StopRequested extends Error {
  constructor(readonly point: string) {
    super("stop requested");
    this.name = "StopRequested";
  }
}

// ---- 通信の観測と止め ----

interface Sent {
  method: string;
  path: string;
  /** 本文の `kind`（中継）・`step`（登録）。 */
  tag: string | undefined;
  forwarded: boolean;
}

interface Hold {
  match: (sent: Sent) => boolean;
  /** "request": 届ける前に止める。"response": 届けて、応答を返す前に止める。 */
  at: "request" | "response";
  reached: PromiseWithResolvers<Sent>;
  release: PromiseWithResolvers<void>;
}

function shape(input: string | URL | Request, options?: RequestInit): Omit<Sent, "forwarded"> {
  const path = new URL(requestUrl(input)).pathname
    .replace(/\/v1\/pairings\/[a-f0-9]{32}/u, "/v1/pairings/:sid")
    .replace(/\/v1\/enrollments\/[^/]+/u, "/v1/enrollments/:id");
  let tag: string | undefined;
  const body = options?.body;
  if (body instanceof Uint8Array) {
    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
      if (isRecord(parsed)) {
        if (typeof parsed["kind"] === "string") tag = parsed["kind"];
        else if (typeof parsed["step"] === "string") tag = parsed["step"];
      }
    } catch {
      tag = undefined;
    }
  }
  return { method: options?.method ?? "GET", path, tag };
}

function abortError(): DOMException {
  return new DOMException("aborted", "AbortError");
}

/** D1 の通信: すべての要求を記録し、試験が決めた一つを止められる。止めた後に signal が止まっていれば届けない（fetch と同じ）。 */
function observed(relay: DeviceServer) {
  const sent: Sent[] = [];
  const holds: Hold[] = [];
  let alterAccount = false;
  const transport: typeof fetch = async (input, options) => {
    const entry: Sent = { ...shape(input, options), forwarded: false };
    sent.push(entry);
    const hold = holds.find((candidate) => candidate.match(entry));
    if (hold !== undefined) holds.splice(holds.indexOf(hold), 1);
    if (hold?.at === "request") {
      hold.reached.resolve(entry);
      await hold.release.promise;
    }
    if (options?.signal?.aborted === true) throw abortError();
    entry.forwarded = true;
    const response = await relay.forward(input, options);
    if (hold?.at === "response") {
      hold.reached.resolve(entry);
      await hold.release.promise;
    }
    if (alterAccount && entry.method === "GET" && entry.path === "/v1/devices" && response.ok) {
      const list: unknown = await response.json();
      if (!isRecord(list)) throw new Error("expected a device list");
      return Response.json({ ...list, account_id: "f".repeat(64) });
    }
    return response;
  };
  return {
    transport,
    sent,
    /** 次に `match` に合う要求を止める。 */
    hold(match: (sent: Sent) => boolean, at: Hold["at"] = "request") {
      const entry: Hold = {
        match,
        at,
        reached: Promise.withResolvers<Sent>(),
        release: Promise.withResolvers<void>(),
      };
      holds.push(entry);
      return {
        reached: entry.reached.promise,
        release: () => {
          entry.release.resolve();
        },
      };
    },
    alterAccount(value: boolean) {
      alterAccount = value;
    },
  };
}

type Observed = ReturnType<typeof observed>;

const isStart = (entry: Sent) => entry.method === "POST" && entry.path === "/v1/enrollments";
const isRelay = (entry: Sent) => entry.path.startsWith("/v1/pairings/");

function counts(log: Sent[]) {
  const forwarded = log.filter((entry) => entry.forwarded);
  return {
    relay: forwarded.some((entry) => isRelay(entry)),
    relayCancel: forwarded.filter(
      (entry) => isRelay(entry) && entry.method === "POST" && entry.tag === "cancel",
    ).length,
    starts: forwarded.filter((entry) => isStart(entry)).length,
    contributions: forwarded.filter((entry) => entry.tag === "reshare_contribution").length,
    cleanup: forwarded.filter(
      (entry) => entry.path.startsWith("/v1/enrollments/") && entry.tag === "cancel",
    ).length,
  };
}

// ---- 二台 ----

/** 照合コードを持つ D2（`joinSas`）。 */
function receiver(rt: Runtime) {
  const control = new AbortController();
  const code = Promise.withResolvers<string>();
  const ready = Promise.withResolvers<void>();
  let controls: SasControls | undefined;
  const ui: SasUi = {
    onControls(value) {
      controls = value;
    },
    onView(view) {
      if (view.phase === "waiting") code.resolve(view.sid);
      if (view.phase === "comparing") ready.resolve();
    },
    sleep: (_ms, signal) => sleep(100, signal),
  };
  const join = joinSas(rt, ui, undefined, control.signal);
  void join.catch(() => {});
  return {
    code: Promise.race([
      code.promise,
      join.then(() => {
        throw new Error("receiver ended before publication");
      }),
    ]),
    ready: ready.promise,
    join,
    confirm: () => required(controls, "D2 controls").confirm(),
    async close() {
      control.abort();
      const joined = await join.catch(() => null);
      if (joined !== null) {
        await joined.attempt.releaseLease().catch(() => {});
        joined.attempt.free();
      }
    },
  };
}

type Outcome = FlowObserved["outcome"];

/** main の `/devices` の D1 の照合（`SasSession` + `runSas`）の写し。 */
function d1Page(owner: Account, sid: string) {
  const page = new AbortController();
  const local = new AbortController();
  const signal = AbortSignal.any([page.signal, local.signal]);
  const views: SasView[] = [];
  const during: { label: string; view: SasView }[] = [];
  let label: string | undefined;
  let view: SasView | undefined;
  let controls: SasControls | undefined;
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
  const offered = Promise.withResolvers<BrowserOffer>();
  let notice = "";
  let completedCalls = 0;
  let finishCalls = 0;
  const ui: SasUi = {
    onView(current) {
      views.push(current);
      if (label !== undefined) during.push({ label, view: current });
      if (!signal.aborted) view = current;
      reachedPhase(current.phase).resolve();
    },
    onControls(current) {
      controls = current;
      controlled.resolve();
    },
    sleep: (_ms, wait) => sleep(100, wait),
  };
  const run = (async () => {
    const offer = await offerSas(owner, sid, NAME, ui, signal);
    job = offer;
    offered.resolve(offer);
    try {
      while (!signal.aborted) {
        completedCalls += 1;
        // oxlint-disable-next-line eslint/no-await-in-loop -- the page's poll of this attempt
        if (await offer.completed()) {
          signal.throwIfAborted();
          if (!signal.aborted) notice = "端末が追加されました。";
          return;
        }
        // oxlint-disable-next-line eslint/no-await-in-loop -- the page's poll of this attempt
        await sleep(100, signal);
      }
      signal.throwIfAborted();
    } finally {
      finishCalls += 1;
      await offer.finish().catch(() => {});
    }
  })();
  void offered.promise.catch(() => {});
  const ended = run.then(
    (): Outcome => (notice === "" ? "ok-silent" : "added"),
    (cause: unknown): Outcome => {
      if (page.signal.aborted) return "page-ended";
      if (local.signal.aborted) return "local-stop";
      if (cause instanceof SasEnded) return `ended:${cause.reason}`;
      if (cause instanceof RegistrationBusy) return "busy";
      if (cause instanceof SasStartRejected) return `rejected:${cause.reason}`;
      if (cause instanceof DOMException) return `dom:${cause.name}`;
      if (cause instanceof ApiFailure) return `api:${cause.code}`;
      return "other";
    },
  );
  /** 同期の呼び出しの中で受けた view を、`name` の印で記録する（8.3 の同期の伝播）。 */
  const within = (name: string, action: () => void) => {
    label = name;
    try {
      action();
    } finally {
      label = undefined;
    }
  };
  return {
    run,
    ended,
    views,
    during,
    signal,
    controlled: controlled.promise,
    reached: (phase: SasView["phase"]) => reachedPhase(phase).promise,
    offered: offered.promise,
    job: () => job,
    calls: () => ({ completedCalls, finishCalls }),
    /** 準備中の「中止する」（`SasSession.svelte:105`）。 */
    stopPreparing(reason?: unknown) {
      within("stopPreparing", () => {
        local.abort(reason);
      });
    },
    /** S5b の止め方（docs/ui-s5-plan.md 2.4 の 2）: 試行の `local.abort(reason)` を、段階によらず直接呼ぶ。 */
    abortLocal(reason: unknown) {
      within("abortLocal", () => {
        local.abort(reason);
      });
    },
    /** 照合の画面の「中止する」（`SasSession.svelte:88-91`）。 */
    cancel(reason?: unknown) {
      within("cancel", () => {
        if (controls !== undefined && view?.phase !== "verified") controls.reject();
        else local.abort(reason);
      });
    },
    different() {
      within("different", () => {
        controls?.reject();
      });
    },
    match: () => required(controls, "D1 controls").confirm(),
    /** 文書を離れる（再読み込み・別のルート）: ページの寿命が止まる。 */
    leave() {
      page.abort();
    },
    phase: () => view?.phase,
  };
}

type D1Page = ReturnType<typeof d1Page>;

async function records(rt: Runtime): Promise<number> {
  const starts = await rawGet(rt.db, "meta", `sas:${rt.origin}:starts`);
  return Array.isArray(starts) ? starts.length : 0;
}

async function peerState(owner: Account, peer: string | undefined): Promise<FlowObserved["peer"]> {
  if (peer === undefined) return "absent";
  const list = await devices(owner.api);
  return list.devices.find((device) => device.device_key === peer)?.state ?? "absent";
}

async function tally(
  owner: Account,
  net: Observed,
  attempt: D1Page,
  peer?: string,
): Promise<FlowObserved> {
  const outcome = await attempt.ended;
  return {
    outcome,
    records: await records(owner.rt),
    ...counts(net.sent),
    polled: attempt.calls().completedCalls > 0,
    finishCalls: attempt.calls().finishCalls,
    signal: attempt.signal.aborted,
    peer: await peerState(owner, peer),
  };
}

/** 観測のある通信を持つ、登録済みの D1（作った後の数だけを数える）。 */
async function donor(factory?: IDBFactory) {
  const net = observed(server);
  const base = await browser(server, net.transport);
  const rt = factory === undefined ? base : { ...base, db: tab(factory) };
  if (factory !== undefined) base.db.close();
  const owner = await registerOwner(server, nextInvite(), rt);
  net.sent.splice(0);
  return { owner, net };
}

function close(owner: Account): void {
  owner.key.free();
  owner.rt.db.close();
}

function expectBaseline(point: FlowPoint, actual: FlowObserved | FlowNumbers): void {
  if (process.env["RIME_SAS_BASELINE_PRINT"] === "1")
    // oxlint-disable-next-line eslint/no-console -- measuring the baseline
    console.log(`BASELINE ${point} ${JSON.stringify(actual)}`);
  expect({ point, ...actual }).toEqual({ point, ...SAS_FLOW_BASELINE[point] });
}

const randomSid = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

// ---- N1・N12: 照合を一回、一致して成功。終わった後に同じ照合コード ----

test.skipIf(!available)(
  "N1 one matched comparison adds the device; N12 the same code afterwards is used before any request",
  async () => {
    const { owner, net } = await donor();
    const rt = await browser(server);
    const d2 = receiver(rt);
    try {
      const sid = await d2.code;
      const d1 = d1Page(owner, sid);
      await Promise.all([d1.reached("comparing"), d2.ready]);
      await d1.match();
      await d2.confirm();
      const joined = required(await d2.join, "verified receiver");
      const active = await activated(rt, joined.attempt);
      const peer = active.account.key.publicKey;
      expectBaseline("N1", await tally(owner, net, d1, peer));
      active.account.key.free();
      joined.attempt.free();

      net.sent.splice(0);
      const again = d1Page(owner, sid);
      expectBaseline("N12", await tally(owner, net, again, peer));
    } finally {
      await d2.close();
      close(owner);
      rt.db.close();
    }
  },
  40_000,
);

// ---- N2a・N2b: 準備中（P0・P1・P2）に照合の画面の「中止する」 ----

/** P1: `recordSasStart` の取引の中で、記録の行を書いた直後（取引はまだ確定せず、止めれば書かれない）。 */
function atRecord(action: () => void): void {
  // oxlint-disable-next-line typescript/unbound-method -- rebound to the intercepted object store
  const add = IDBObjectStore.prototype.add;
  let once = true;
  vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(function (
    this: IDBObjectStore,
    value: unknown,
    key?: IDBValidKey,
  ) {
    const request = add.call(this, value, key);
    if (once && typeof key === "string" && /^sas:.*:sid:[a-f0-9]{32}$/u.test(key)) {
      once = false;
      action();
    }
    return request;
  });
}

const clock = (entry: Sent) => entry.method === "GET" && entry.path === "/v1/server";
const firstRead = (entry: Sent) =>
  entry.method === "GET" && entry.path === "/v1/pairings/:sid/messages";

test.skipIf(!available).each([
  ["N2a-P0", "P0"],
  ["N2a-P1", "P1"],
  ["N2b-P2-clock", "P2-clock"],
  ["N2b-P2-relay", "P2-relay"],
] as const)(
  "%s the preparing cancel stops before the comparison",
  async (point, where) => {
    const { owner, net } = await donor();
    try {
      let d1: D1Page | undefined;
      if (where === "P0") {
        d1 = d1Page(owner, randomSid());
        d1.stopPreparing();
      } else if (where === "P1") {
        atRecord(() => {
          d1?.stopPreparing();
        });
        d1 = d1Page(owner, randomSid());
      } else {
        const held = net.hold(where === "P2-clock" ? clock : firstRead);
        d1 = d1Page(owner, randomSid());
        await held.reached;
        d1.stopPreparing();
        held.release();
      }
      expectBaseline(point, await tally(owner, net, d1));
    } finally {
      close(owner);
    }
  },
  30_000,
);

// ---- N3〜N6: 照合の画面の「中止する」「違う・中止」 ----

async function compared(hold?: (net: Observed) => { reached: Promise<Sent>; release(): void }) {
  const { owner, net } = await donor();
  const rt = await browser(server);
  const d2 = receiver(rt);
  const sid = await d2.code;
  const gate = hold?.(net);
  const d1 = d1Page(owner, sid);
  return { owner, net, rt, d2, d1, gate };
}

test.skipIf(!available)(
  "N3 cancel while waiting for the other device sends one cancel notice and no start",
  async () => {
    const { owner, net, rt, d2, d1, gate } = await compared((n) => n.hold(firstRead));
    try {
      const held = required(gate, "held read");
      await held.reached;
      // 二回目の読み取り（照合の画面の `waiting`、`controls` あり）で止める。
      const second = net.hold(firstRead);
      held.release();
      await d1.controlled;
      await second.reached;
      expect(d1.phase()).toBe("waiting");
      d1.cancel();
      second.release();
      expectBaseline("N3", await tally(owner, net, d1));
    } finally {
      await d2.close();
      close(owner);
      rt.db.close();
    }
  },
  30_000,
);

test.skipIf(!available)(
  "N4 the different-and-cancel button while comparing sends one cancel notice and no start",
  async () => {
    const { owner, net, rt, d2, d1 } = await compared();
    try {
      await Promise.all([d1.reached("comparing"), d2.ready]);
      d1.different();
      expectBaseline("N4", await tally(owner, net, d1));
    } finally {
      await d2.close();
      close(owner);
      rt.db.close();
    }
  },
  30_000,
);

test.skipIf(!available)(
  "N5 cancel while waiting for the other MAC starts nothing",
  async () => {
    const { owner, net, rt, d2, d1 } = await compared();
    try {
      await Promise.all([d1.reached("comparing"), d2.ready]);
      await d1.match();
      expect(d1.phase()).toBe("waiting-mac");
      d1.cancel();
      // N5 は数だけを比べる（4.1）。終わり方（文に当たる）は S5b の新しい経路の試験で見る。
      const { outcome: _text, ...numbersOnly } = await tally(owner, net, d1);
      expectBaseline("N5", numbersOnly);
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
  "%s cancel after verification stops this device's registration steps",
  async (point, where) => {
    const { owner, net, rt, d2, d1 } = await compared();
    let peer: string | undefined;
    try {
      await Promise.all([d1.reached("comparing"), d2.ready]);
      let held: { reached: Promise<Sent>; release(): void };
      let other: { reached: Promise<Sent>; release(): void } | undefined;
      if (where === "V0") {
        // 照合済みの後、最初の要求（`settleDonor` の時計合わせ）を届ける前。登録の開始はまだ一つも送っていない。
        held = net.hold(clock);
      } else if (where === "V1") {
        // 片方の開始を届け、その応答の前。もう片方は届ける前に止める（送っていない）。
        held = net.hold(isStart, "response");
        other = net.hold(isStart);
      } else {
        // 両方の応答の後、`completed()` の確かめ（一覧の読み取り）の間。
        held = net.hold((entry) => entry.method === "GET" && entry.path === "/v1/devices");
      }
      await d1.match();
      await d2.confirm();
      const joined = required(await d2.join, "verified receiver");
      peer = joined.attempt.key.publicKey;
      if (where === "V2") {
        // 開始の前の一覧の読み取りは届ける。`offerSas` が返った後の読み取りで止める。
        held.release();
        await d1.offered;
        held = net.hold((entry) => entry.method === "GET" && entry.path === "/v1/devices");
      }
      await held.reached;
      // V1: 片方の応答を保留した時点から観測する。main は二本目もすぐ発行する（`qr-offer.ts:150-153` の並行）ので
      // 到達を待つが、到達は止める条件にしない（S5b で二本目を発行しなければ、上限の後にそのまま止める）。
      if (other !== undefined) await Promise.race([other.reached, sleep(5000)]);
      expect(d1.phase()).toBe("verified");
      // 止める時点の、登録の開始の発行（transport に来た数）と、実サーバへの転送の数を分けて残す。
      const atStop = {
        issued: net.sent.filter((entry) => isStart(entry)).length,
        forwarded: net.sent.filter((entry) => isStart(entry) && entry.forwarded).length,
      };
      d1.cancel();
      held.release();
      other?.release();
      expectBaseline(point, { ...(await tally(owner, net, d1, peer)), atStop });
    } finally {
      await d2.close();
      close(owner);
      rt.db.close();
    }
  },
  40_000,
);

// ---- N9: 再読み込み（ページの寿命が止まり、同じ保存の新しい文書）→ 同じ照合コード ----

test.skipIf(!available).each([
  ["N9a-P0", "P0"],
  ["N9a-P1", "P1"],
  ["N9b-P2", "P2"],
  ["N9b-waiting", "waiting"],
] as const)(
  "%s reload and the same code again",
  async (point, where) => {
    const factory = freshFactory();
    const { owner, net } = await donor(factory);
    const rt = await browser(server);
    const d2 = receiver(rt);
    let reopened: Account | undefined;
    try {
      const sid = await d2.code;
      let d1: D1Page | undefined;
      if (where === "P0") {
        d1 = d1Page(owner, sid);
        d1.leave();
      } else if (where === "P1") {
        atRecord(() => {
          d1?.leave();
        });
        d1 = d1Page(owner, sid);
      } else if (where === "P2") {
        const held = net.hold(clock);
        d1 = d1Page(owner, sid);
        await held.reached;
        d1.leave();
        held.release();
      } else {
        d1 = d1Page(owner, sid);
        await d1.controlled;
        d1.leave();
      }
      const first = await tally(owner, net, d1);
      vi.restoreAllMocks();
      // 新しい文書: 同じ保存（IndexedDB と Web Lock）を開き直す。
      reopened = { ...owner, rt: { ...owner.rt, db: tab(factory) } };
      net.sent.splice(0);
      const again = d1Page(reopened, sid);
      const outcome = await Promise.race([
        again.ended,
        again.controlled.then(() => "started" as const),
      ]);
      again.leave();
      await again.ended;
      const second = counts(net.sent);
      expectBaseline(point, {
        ...first,
        again: { outcome, records: await records(reopened.rt), relay: second.relay },
      });
    } finally {
      await d2.close();
      reopened?.rt.db.close();
      close(owner);
      rt.db.close();
    }
  },
  40_000,
);

// ---- N10: 二つの文書（同じ保存と Web Lock）で同時に照合を始める ----

test.skipIf(!available)(
  "N10 a second document is refused by the registration lease before any request or record",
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
      const first = d1Page(owner, sid);
      await first.controlled;
      const before = await records(owner.rt);
      const second = d1Page(later, sid);
      const outcome = await second.ended;
      const secondCounts = counts(laterNet.sent);
      first.cancel();
      const firstTally = await tally(owner, net, first);
      expectBaseline("N10", {
        ...firstTally,
        again: {
          outcome,
          records: (await records(owner.rt)) - before,
          relay: secondCounts.relay || laterNet.sent.length > 0,
        },
      });
    } finally {
      await d2.close();
      later.rt.db.close();
      close(owner);
      rt.db.close();
    }
  },
  40_000,
);

// ---- 8.3 の S5a の三つの確かめ ----

function settle(promise: Promise<boolean>) {
  return promise.then(
    (value) => ({ resolved: value }),
    (error: unknown) => ({
      rejected:
        error instanceof ApiFailure
          ? `api:${error.code}`
          : error instanceof DOMException
            ? `dom:${error.name}`
            : "other",
    }),
  );
}

/** S5b の `attemptAdded`（docs/ui-s5-plan.md 2.5）の条件。S5a では製品に置かないので、試験の中の基準の写し。 */
function attemptAddedReference(
  list: DeviceList,
  scope: { account: string; peer: string; pairs: { user: string; signer: string } },
): "added" | "peer-active" | "absent" | "mismatch" {
  if (list.account_id !== scope.account) return "mismatch";
  const target = list.devices.find((device) => device.device_key === scope.peer);
  if (target?.state !== "active") return "absent";
  const has = (purpose: "user" | "signer", id: string) =>
    target.pairs.some(
      (pair) => pair.state === "active" && pair.purpose === purpose && pair.pair_id === id,
    );
  return has("user", scope.pairs.user) && has("signer", scope.pairs.signer)
    ? "added"
    : "peer-active";
}

test.skipIf(!available)(
  "8.3-1 with the attempt signal alive, finish() alone makes the same job's completed() unusable; the account API still reads",
  async () => {
    const { owner, net } = await donor();
    const rt = await browser(server);
    const d2 = receiver(rt);
    // 比べる試行は、ページの自動の確かめ（`d1Page` の poll）から分ける: `offerSas` を直接、止めない signal で呼ぶ。
    const live = new AbortController();
    let recipient: Awaited<ReturnType<typeof activated>>["account"] | undefined;
    try {
      const sid = await d2.code;
      const comparing = Promise.withResolvers<void>();
      const controls = Promise.withResolvers<SasControls>();
      const ui: SasUi = {
        onView(view) {
          if (view.phase === "comparing") comparing.resolve();
        },
        onControls(value) {
          controls.resolve(value);
        },
        sleep: (_ms, signal) => sleep(100, signal),
      };
      const offer = offerSas(owner, sid, NAME, ui, live.signal);
      await Promise.all([comparing.promise, d2.ready]);
      await (await controls.promise).confirm();
      await d2.confirm();
      const [job, joining] = await Promise.all([offer, d2.join]);
      const joined = required(joining, "verified receiver").attempt;
      const scope = { account: owner.accountId, peer: joined.key.publicKey };
      // 相手の端末がまだ有効でない間: どちらも「追加された」と言わない。
      const results: Record<string, unknown> = {};
      const beforeActive = {
        completed: await settle(job.completed()),
        reference: attemptAddedReference(await devices(owner.api), {
          ...scope,
          pairs: { user: "", signer: "" },
        }),
      };
      results["beforeActive"] = beforeActive;
      const active = await activated(rt, joined);
      recipient = active.account;
      const pairs = {
        user: active.account.identity.user.pairId,
        signer: active.account.identity.signer.pairId,
      };
      const list = await devices(owner.api);
      results["afterActive"] = {
        completed: await settle(job.completed()),
        reference: attemptAddedReference(list, { ...scope, pairs }),
        swapped: attemptAddedReference(list, {
          ...scope,
          pairs: { user: pairs.signer, signer: pairs.user },
        }),
        otherAccount: attemptAddedReference(list, { ...scope, account: "e".repeat(64), pairs }),
      };
      // 一覧のアカウントが試行のアカウントと違う: 今の `completed()` は `invalid_response` を投げる（残す）。
      net.alterAccount(true);
      results["mismatch"] = await settle(job.completed());
      net.alterAccount(false);
      // 同じ job で、`finish()` の前と後を比べる。試行の signal は止めない（`finish()` だけの効き目）。
      const beforeFinish = await settle(job.completed());
      const finished = await job.finish().then(
        () => "resolved",
        () => "rejected",
      );
      results["finish"] = {
        signalAliveBefore: !live.signal.aborted,
        beforeFinish,
        finished,
        signalAliveAfter: !live.signal.aborted,
        // `finish()`（リースの終わり）の後は、同じ job の `completed()` は使えない（書き手に結び付いた client が止まる）。
        afterFinish: await settle(job.completed()),
      };
      // 閉じた後の読み直しの手段: 試行のアカウントの API（副作用の無い取得）は、リースの後も読める。
      results["accountApiAfterFinish"] = attemptAddedReference(await devices(owner.api), {
        ...scope,
        pairs,
      });
      if (process.env["RIME_SAS_BASELINE_PRINT"] === "1")
        // oxlint-disable-next-line eslint/no-console -- measuring the baseline
        console.log(`BASELINE 8.3-1 ${JSON.stringify(results)}`);
      expect(results).toEqual(SAS_CHECKS["8.3-1"]);
    } finally {
      // 後片付けの止めは、確かめの後。
      live.abort();
      recipient?.key.free();
      await d2.close();
      close(owner);
      rt.db.close();
    }
  },
  40_000,
);

test.skipIf(!available).each(["waiting", "comparing", "waiting-mac"] as const)(
  "8.3-2 local.abort(reason) reaches the driver's closed view synchronously (%s)",
  async (phase) => {
    const { owner, net, rt, d2, d1, gate } = await compared((n) => n.hold(firstRead));
    let second: { reached: Promise<Sent>; release(): void } | undefined;
    try {
      const first = required(gate, "held read");
      if (phase === "waiting") {
        // 照合の画面の `waiting`（`controls` あり）で、二回目の読み取りを止めて段階を固定する。
        await first.reached;
        second = net.hold(firstRead);
        first.release();
        await d1.controlled;
        await second.reached;
      } else {
        first.release();
        await Promise.all([d1.reached("comparing"), d2.ready]);
        if (phase === "waiting-mac") await d1.match();
      }
      expect(d1.phase()).toBe(phase);
      const reason = new StopRequested(phase);
      d1.abortLocal(reason);
      const synchronous = d1.during
        .filter((entry) => entry.label === "abortLocal")
        .map((entry) => `${entry.view.phase}:${entry.view.reason ?? ""}`);
      second?.release();
      await d1.ended;
      expect(synchronous).toEqual(["aborted:closed"]);
      expect(d1.views.at(-1)).toMatchObject({ phase: "aborted", reason: "closed" });
    } finally {
      second?.release();
      await d2.close();
      close(owner);
      rt.db.close();
    }
  },
  30_000,
);

test.skipIf(!available).each(["P0", "P1", "P2-clock", "P2-relay"] as const)(
  "8.3-3 a preparing local.abort(reason) ends run with the same reason object (%s)",
  async (where) => {
    const { owner, net } = await donor();
    try {
      const reason = new StopRequested(where);
      let d1: D1Page | undefined;
      if (where === "P0") {
        d1 = d1Page(owner, randomSid());
        d1.stopPreparing(reason);
      } else if (where === "P1") {
        atRecord(() => {
          d1?.stopPreparing(reason);
        });
        d1 = d1Page(owner, randomSid());
      } else {
        const held = net.hold(where === "P2-clock" ? clock : firstRead);
        d1 = d1Page(owner, randomSid());
        await held.reached;
        d1.stopPreparing(reason);
        held.release();
      }
      const thrown = await d1.run.then(
        () => "resolved",
        (error: unknown) => error,
      );
      expect(thrown).toBe(reason);
    } finally {
      close(owner);
    }
  },
  30_000,
);

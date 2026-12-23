/* oxlint-disable eslint/max-lines-per-function, import/max-dependencies -- moved unchanged from sas-baseline.integration.spec.ts: the transport observes and holds every HTTP step, the receiver drives the real D2 */
// SAS の基準と停止の結合試験（`sas-baseline.integration.spec.ts`〔UI-S5a〕と `sas-stop.integration.spec.ts`〔UI-S5b〕）の
// 共通の手順（`sas-integration/integration-support.ts`。ESLint の試験の補助の名前）: 通信の観測と止め（HTTP の横取り）、相手の端末（D2）、記録・相手の状態の読み取り、観測の点の合図。
// UI-S5b で、二つの試験が同じ観測の点と数え方を使うように、S5a の試験の中から移した（中身は変えていない。L125 の 2）。
import { vi } from "vite-plus/test";
import { devices } from "../../account/index.ts";
import { requestUrl, type DeviceServer } from "../../account/integration-support.ts";
import { isRecord } from "../../api/error.ts";
import { deriveSasSid, normalizeSasCode } from "../../pairing/sas-code.ts";
import { rawGet } from "../../storage/test-support.ts";
import type { Account } from "../account-flow.ts";
import { pollJoining } from "../device-flow.ts";
import { required } from "../flow-support.ts";
import type { Runtime } from "../runtime.ts";
import { joinSas, type SasControls, type SasUi } from "../sas-flow.ts";
import { sleep } from "../time.ts";

/** 相手の端末（D2）が有効になるまで、新しい端末の確かめ（`pollJoining`）を繰り返す。 */
export async function activated(rt: Runtime, attempt: Parameters<typeof pollJoining>[1]) {
  for (let tries = 0; tries < 100; tries += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- the new device's poll
    const joined = await pollJoining(rt, attempt);
    if (joined !== null) return joined;
    // oxlint-disable-next-line eslint/no-await-in-loop -- the new device's poll
    await sleep(100);
  }
  throw new Error("expected an active receiver");
}

// ---- 通信の観測と止め ----

export interface Sent {
  method: string;
  path: string;
  /** 本文の `kind`（中継）・`step`（登録）。 */
  tag: string | undefined;
  forwarded: boolean;
}

export interface Hold {
  match: (sent: Sent) => boolean;
  /** "request": 届ける前に止める。"response": 届けて、応答を返す前に止める。 */
  at: "request" | "response";
  reached: PromiseWithResolvers<Sent>;
  release: PromiseWithResolvers<void>;
}

export function shape(
  input: string | URL | Request,
  options?: RequestInit,
): Omit<Sent, "forwarded"> {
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

export function abortError(): DOMException {
  return new DOMException("aborted", "AbortError");
}

/** D1 の通信: すべての要求を記録し、試験が決めた一つを止められる。止めた後に signal が止まっていれば届けない（fetch と同じ）。 */
export function observed(relay: DeviceServer) {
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

export type Observed = ReturnType<typeof observed>;

export const isStart = (entry: Sent) => entry.method === "POST" && entry.path === "/v1/enrollments";
export const isRelay = (entry: Sent) => entry.path.startsWith("/v1/pairings/");

export function counts(log: Sent[]) {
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

/** 新しい端末の画面に出た 8 桁を D1 の欄に入れたとき、欄が渡す sid。 */
export function shownSid(code: string): string {
  const input = normalizeSasCode(code);
  if (input.kind !== "code") throw new Error("expected eight digits");
  return required(deriveSasSid(input.digits), "a sid for the shown code");
}

/** 照合コードを持つ D2（`joinSas`）。 */
export function receiver(rt: Runtime) {
  const control = new AbortController();
  const shown = Promise.withResolvers<string>();
  const ready = Promise.withResolvers<void>();
  let controls: SasControls | undefined;
  const ui: SasUi = {
    onControls(value) {
      controls = value;
    },
    onView(view) {
      if (view.code !== undefined) shown.resolve(view.code);
      if (view.phase === "comparing") ready.resolve();
    },
    sleep: (_ms, signal) => sleep(100, signal),
  };
  const join = joinSas(rt, ui, undefined, control.signal);
  void join.catch(() => {});
  /** 画面に出た 8 桁。 */
  const digits = Promise.race([
    shown.promise,
    join.then(() => {
      throw new Error("receiver ended before publication");
    }),
  ]);
  return {
    digits,
    code: digits.then(shownSid),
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

export async function records(rt: Runtime): Promise<number> {
  const starts = await rawGet(rt.db, "meta", `sas:${rt.origin}:starts`);
  return Array.isArray(starts) ? starts.length : 0;
}

export async function peerState(owner: Account, peer: string | undefined): Promise<string> {
  if (peer === undefined) return "absent";
  const list = await devices(owner.api);
  return list.devices.find((device) => device.device_key === peer)?.state ?? "absent";
}

export const randomSid = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/** P1: `recordSasStart` の取引の中で、記録の行を書いた直後（取引はまだ確定せず、止めれば書かれない）。 */
export function atRecord(action: () => void): void {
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

export const clock = (entry: Sent) => entry.method === "GET" && entry.path === "/v1/server";
export const firstRead = (entry: Sent) =>
  entry.method === "GET" && entry.path === "/v1/pairings/:sid/messages";

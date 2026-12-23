/* oxlint-disable typescript/no-unsafe-type-assertion, eslint/max-lines-per-function, eslint/max-lines, import/max-dependencies -- 試験用のビルドだけの、作り物の端末の処理 */
/**
 * 端末のシートの本物の入口の試験（docs/ui-sheets.md 6.3 の UI-S4 のゲート）で使う、作り物の端末の処理。
 * `VITE_RIME_UI_HARNESS=1` のビルドだけに入る。サーバ・中継・rime-wasm は使わない。
 *
 * - 端末の追加（QR・貼り付け）は、準備（`addDevice`）を試験が `devices.ready()` で終えるまで保つ。完了は
 *   `devices.complete()` で、一覧に新しい端末を足す。
 * - 復旧キットは、準備を `devices.kitReady()` で終え、公開の待ち（`app.settleKit`）を `devices.publish(result)` で終える。
 * - 絵文字の照合（D1）は、待機 → 絵文字 → 「同じ」の後に `devices.sasVerify()` で照合済みに進み、追加が済む。
 *   比べ合いへは `devices.sasCompare()` で進む。`devices.sasFail(reason)` で、その理由で終わる（今の失敗の文が出ることを見る）。
 * - 失効と失効の取り消しは、`devices.finishRevoke()` まで送信中のまま（送信中のガードを見る）。
 * - 渡された signal（ページの寿命を含む）を記録し、試験が「中止が実行されたか」を読む（3.2）。
 * - 照合の段階の作り物（UI-S5a。docs/ui-s5-plan.md 4.1・8.4 の最初）: 起動の設定（`harness-app.ts`）の
 *   `sas: "staged"` のときだけ、照合を観測の点（P0〜P2・V0〜V2）ごとに止め、`devices.sasAdvance()` で一つずつ
 *   進める。登録のリースの代わりに本物の Web Lock（`rime-ui-harness:sas`）を取り、二つの文書の同時の開始を断る。
 *   照合コードの記録（1 日の枠と使ったコード）と試行の signal が止まった数は `sessionStorage` に置き、再読み込み・
 *   着地で文書が替わっても数える（同じコードは `used` で断る）。設定が無ければ、上の今の動きのまま（S4 の試験は
 *   そのまま通る）。
 *
 * - UI-S5b の広げ（docs/ui-s5-plan.md 8.4）: 照合済みで相手の鍵（`onVerified`）と組の id（job の `pairs`）を渡す。
 *   `devices.sasHoldPeer()` で鍵を渡すのを `devices.sasPeer()` まで遅らせる（鍵の無い照合済み）。照合の試行の
 *   signal が止まったら、本物と同じく、ドライバの前（P0〜P2）は止めた理由の物で、照合の画面（waiting〜waiting-mac）は
 *   同期に `aborted:closed` を出してから終わる。`devices.sasHoldEnd()` の後は、試行の終わり（リースの解放と `run` の
 *   返り）を `devices.sasReleaseEnd()` まで保つ（精算中の抑止を見る）。閉じた後の読み直し（`devices`）の結果は
 *   `devices.sasRecheck(kind)` で選び、表示のための取り直しだけ別のアカウントにするのは `devices.sasDisplayMismatch()`。
 *
 * 招待コード・照合コードの値は記録しない（3.1 の「入れないもの」。使ったコードは短い指紋だけを置く）。
 */
import type { DeviceInfo, DeviceKind, DeviceList } from "@rime/api-types";
import { cancelRevocation, revokeDevice } from "../../lib/account/revocation.ts";
import type { AbortReason, SasView } from "../../lib/pairing/sas-driver.ts";
import { shownEmoji } from "../../lib/pairing/emoji.ts";
import type { AppState, KitJob } from "../../lib/ui/app.svelte.ts";
import type { DeviceEnv } from "../../lib/ui/device-sheets.ts";
import { SasEnded, type SasUi } from "../../lib/ui/sas-flow.ts";
import { ApiFailure } from "../../lib/api/index.ts";
import { RegistrationBusy, SasStartRejected } from "../../lib/storage/index.ts";
import type { BrowserOffer } from "../../lib/ui/qr-offer.ts";
import { harnessHooks } from "./harness-state.svelte.ts";

export const NEW_DEVICE_KEY = "9".repeat(64);
export const KIT_KEY = "8".repeat(64);
const HOLD_REFRESH = "rimeUiHarnessHoldRefresh";
/** 文書をまたぐ照合の記録（同じタブの `sessionStorage`）。 */
const SAS_LEDGER = "rimeUiHarnessSasLedger";
/** 登録のリースの代わりの Web Lock の名前。試験用のビルドの印（`check-ui-harness.mjs`）を兼ねる。 */
const SAS_LOCK = "rime-ui-harness:sas";
/** 作り物の、復旧キットの組の id（目的ごと）。 */
const KIT_PAIRS = { user: "5".repeat(64), signer: "4".repeat(64) } as const;
/** 作り物の、照合の試行の組の id（目的ごと）。 */
export const SAS_PAIRS = { user: "7".repeat(64), signer: "6".repeat(64) } as const;
/** 閉じた後の読み直しの作り物の答え。 */
type Recheck = "server" | "added" | "peer-active" | "absent" | "fail" | "mismatch" | "hold";

/**
 * 照合の観測の点（docs/ui-s5-plan.md 4.1）。P0 リースの前、P1 記録の取引の中（未確定）、P2 記録の確定の後の
 * 時計合わせと最初の中継の読み取り、V0 照合済みで登録の開始の前、V1 開始の片方を送り応答の前、V2 両方の応答の後で
 * `completed()` の確かめの間。
 */
type SasPoint =
  | "P0"
  | "P1"
  | "P2"
  | "waiting"
  | "comparing"
  | "waiting-mac"
  | "V0"
  | "V1"
  | "V2"
  | "ended";

/** 照合の段階の作り物の記録（秘密・照合コードは入れない）。 */
interface SasLog {
  /** 照合コードの記録の確定（1 日の枠。文書をまたいで数える）。 */
  records: number;
  /** 中継の読み取りを始めた数（`waiting` に入った数）。 */
  relay: number;
  /** 中止の通知（`reject` の後）の数。 */
  relayCancel: number;
  /** 登録の開始の要求の数（V1 で 1、V2 で 2）。 */
  starts: number;
  /** ページの `completed()` の呼び出しの数。 */
  completedCalls: number;
}

/** 文書をまたぐ記録（同じタブの `sessionStorage`）。 */
interface Ledger {
  /** 照合コードの記録の確定（1 日の枠）の数。 */
  records: number;
  /** 使った照合コードの指紋。 */
  used: string[];
  /** 照合の試行の signal が止まった数（再読み込み・R1c の着地で文書が替わっても数える）。 */
  stopped: number;
}

function readLedger(): Ledger {
  try {
    const raw = sessionStorage.getItem(SAS_LEDGER);
    return raw === null ? { records: 0, used: [], stopped: 0 } : (JSON.parse(raw) as Ledger);
  } catch {
    return { records: 0, used: [], stopped: 0 };
  }
}

function writeLedger(change: (ledger: Ledger) => Ledger): void {
  sessionStorage.setItem(SAS_LEDGER, JSON.stringify(change(readLedger())));
}

/** 照合コードの値を置かないための、短い指紋（同じコードかだけを見る）。 */
function fingerprint(sid: string): string {
  let hash = 2_166_136_261;
  for (const char of sid) hash = Math.imul(hash ^ (char.codePointAt(0) ?? 0), 16_777_619) >>> 0;
  return hash.toString(16);
}

interface Held<T> {
  resolve: (value: T) => void;
  reject: (cause: unknown) => void;
}

/** 試験が読む記録（秘密は入れない）。 */
interface DeviceLog {
  addCalls: number;
  /** 渡された signal のうち、渡したときにすでに中止されていたものの数（次の試行に中止済みの signal を渡さない）。 */
  abortedAtStart: number;
  /** 渡された signal のうち、今は中止されているものの数。 */
  aborted: () => number;
  finishCalls: number;
  /** 一覧の読み直し（`app.refresh`・`app.refreshDevices`）の回数。 */
  refreshCalls: number;
  sasCalls: number;
  revokeCalls: number;
  /** 失効の取り消しの送信を始めた回数（試験が、送信が始まってから終えるため）。 */
  cancelCalls: number;
  /** 閉じた後の読み直し（`devices`）の回数。 */
  readCalls: number;
  /** 表示のための取り直し（`app.refresh(account)`）が別のアカウントで代入されなかった回数。 */
  displayRefused: number;
  /** 表示のための取り直しが一覧に代入した回数（UI-S5b 直し 1 の F2）。 */
  displayApplied: number;
  /** 表示のための取り直しが、試行の失効で代入しなかった回数（F2）。 */
  displayStale: number;
}

function abortError(): DOMException {
  return new DOMException("aborted", "AbortError");
}

function held<T>(signal: AbortSignal | undefined, waiting: Held<T>[]): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const entry = { resolve, reject };
    waiting.push(entry);
    signal?.addEventListener("abort", () => {
      reject(abortError());
    });
  });
}

function releaseAll<T>(waiting: Held<T>[], value: T): void {
  for (const entry of waiting.splice(0)) entry.resolve(value);
}

const EMOJI = new Uint8Array([1, 2, 3, 4, 5, 6, 7]);

/** 作り物の、目的ごとの `active` の組。 */
function activePairs(ids: { user: string; signer: string }): DeviceInfo["pairs"] {
  return [
    { pair_id: ids.user, purpose: "user", state: "active", device_share: "02".padEnd(66, "1") },
    { pair_id: ids.signer, purpose: "signer", state: "active", device_share: "02".padEnd(66, "2") },
  ];
}

export interface HarnessDevicesConfig {
  /** 照合を観測の点ごとに止める作り物にする（UI-S5a の基準）。 */
  sas?: "staged";
}

export function harnessDeviceEnv(
  app: AppState,
  mode: true | "http" | "fresh-list",
  config: HarnessDevicesConfig = {},
): DeviceEnv {
  const hooks = harnessHooks();
  const signals: AbortSignal[] = [];
  const log: DeviceLog = {
    addCalls: 0,
    abortedAtStart: 0,
    aborted: () => signals.filter((signal) => signal.aborted).length,
    finishCalls: 0,
    refreshCalls: 0,
    sasCalls: 0,
    revokeCalls: 0,
    cancelCalls: 0,
    readCalls: 0,
    displayRefused: 0,
    displayApplied: 0,
    displayStale: 0,
  };
  const remember = (signal: AbortSignal | undefined): void => {
    if (signal === undefined) return;
    if (signal.aborted) log.abortedAtStart += 1;
    signals.push(signal);
  };
  let server: DeviceList | undefined = app.list;
  const publish = (): void => {
    app.list = server;
  };
  const change = (key: string, update: Partial<DeviceInfo>): void => {
    if (server === undefined) return;
    server = {
      ...server,
      devices: server.devices.map((device) =>
        device.device_key === key ? { ...device, ...update } : device,
      ),
    };
  };
  const enroll = (key: string, kind: DeviceKind, name: string): void => {
    if (server === undefined || server.devices.some((device) => device.device_key === key)) return;
    const device: DeviceInfo = {
      device_key: key,
      name,
      kind,
      state: "active",
      created_at: 1_790_000_100,
      pairs: [],
    };
    server = { ...server, devices: [...server.devices, device] };
  };

  // 一覧の更新・公開の確かめ・権限ログの公開は、作り物の「サーバ」の一覧を写すだけ。
  // 一覧の読み直し。`sessionStorage` の `rimeUiHarnessHoldRefresh` が "1" の間は、`devices.releaseRefresh()` まで
  // 返さない（再読み込みの直後の照合を待たせる。文書をまたいで効くよう、印は sessionStorage に置く）。
  const refreshes: Held<boolean>[] = [];
  let displayMismatch = false;
  const refresh = async (
    expected?: string,
    live?: () => boolean,
  ): Promise<DeviceList | undefined> => {
    log.refreshCalls += 1;
    if (sessionStorage.getItem(HOLD_REFRESH) === "1") await held(undefined, refreshes);
    // 表示のための取り直しだけが別のアカウントの一覧を返す（docs/ui-s5-plan.md 11.2 の S5b）: 代入しない。
    if (expected !== undefined && (displayMismatch || server?.account_id !== expected)) {
      log.displayRefused += 1;
      return undefined;
    }
    // 頼んだ試行が失効していれば代入しない（本物の `app.refresh` と同じ。直し 1 の F2）。
    if (live?.() === false) {
      log.displayStale += 1;
      return undefined;
    }
    if (expected !== undefined) log.displayApplied += 1;
    if (mode === "fresh-list") {
      const list = structuredClone(server);
      app.list = list;
      return list;
    }
    publish();
    return server;
  };
  app.refresh = refresh;
  app.refreshDevices = async () => {
    await refresh();
  };
  if (mode === "fresh-list") setInterval(() => void app.refreshDevices(true), 30_000);
  app.refreshMembership = () => {
    const members = new Set(server?.devices.map((device) => device.device_key));
    app.publishedMembers = members;
    return Promise.resolve(members);
  };

  const adds: Held<boolean>[] = [];
  const kits: Held<boolean>[] = [];
  const revokes: Held<boolean>[] = [];
  let compare: (() => void) | undefined;
  let sas:
    | { verify: () => void; fail: (reason: AbortReason) => void; phase: () => string }
    | undefined;
  const publications: Held<"published" | "expired" | "closed">[] = [];
  let completed = false;
  let pendingName = "";
  // UI-S5b の広げ。
  let recheck: Recheck = "server";
  const rechecks: Held<boolean>[] = [];
  let holdPeer = false;
  let givePeer: (() => void) | undefined;
  let holdEnd = false;
  const ends: (() => void)[] = [];
  // 次の `reject()` を、結果が先に決まっていた形にする（呼び出しの中で終端を出さず、次の機会にその終わり方で終わる）。
  let raceReject: AbortReason | "verified" | undefined;
  /** 試行の終わり（リースの解放と `run` の返り）を、`sasHoldEnd` の間は保つ。 */
  const ending = (finish: () => void): void => {
    if (holdEnd) ends.push(finish);
    else finish();
  };
  /** 相手の鍵を渡す（`sasHoldPeer` の間は `sasPeer` まで遅らせる）。 */
  const verified = (ui: SasUi): void => {
    const give = () => {
      ui.onVerified?.(NEW_DEVICE_KEY);
    };
    if (holdPeer) givePeer = give;
    else give();
  };

  // 照合の段階の作り物: 各試行の最初の `completed()`（V2 の完了の確かめ）を、`complete` か試行の signal まで保つ。
  const confirming: Held<boolean>[] = [];
  const sasLog: SasLog = { records: 0, relay: 0, relayCancel: 0, starts: 0, completedCalls: 0 };
  let advance: (() => void) | undefined;
  let point: (() => SasPoint) | undefined;
  app.settleKit = (_job: KitJob, signal: AbortSignal) => {
    remember(signal);
    return held(signal, publications).catch(() => "closed" as const);
  };

  hooks["devices"] = {
    log: () => ({ ...log, aborted: log.aborted() }),
    ready: () => {
      releaseAll(adds, true);
    },
    complete: () => {
      completed = true;
      enroll(NEW_DEVICE_KEY, "browser", pendingName);
      change(NEW_DEVICE_KEY, { state: "active", pairs: activePairs(SAS_PAIRS) });
      publish();
      releaseAll(confirming, true);
    },
    kitReady: () => {
      enroll(KIT_KEY, "recovery_kit", "作り物のキット");
      change(KIT_KEY, { state: "enrolling" });
      publish();
      releaseAll(kits, true);
    },
    publish: (result: "published" | "expired") => {
      if (result === "published")
        change(KIT_KEY, { state: "active", pairs: activePairs(KIT_PAIRS) });
      publish();
      releaseAll(publications, result);
    },
    /** 一覧の更新で、端末の状態が変わったことにする（確かめの窓の段階の照合を見る）。 */
    stateOf: (key: string, state: DeviceInfo["state"]) => {
      change(key, {
        state,
        ...(state === "revocation_pending"
          ? { revocation_at: Math.floor(Date.now() / 1000) + 72 * 3600 }
          : {}),
      });
      publish();
    },
    releaseRefresh: () => {
      sessionStorage.removeItem(HOLD_REFRESH);
      releaseAll(refreshes, true);
    },
    /** 失効・取り消しの送信を、その誤りで終える（`network` は応答が分からない、`conflict` は確定した誤り）。 */
    failRevoke: (code: "network" | "conflict") => {
      for (const entry of revokes.splice(0)) entry.reject(new ApiFailure(code));
    },
    finishRevoke: () => {
      releaseAll(revokes, true);
    },
    sasCompare: () => {
      compare?.();
    },
    sasVerify: () => {
      sas?.verify();
    },
    sasFail: (reason: AbortReason) => {
      sas?.fail(reason);
    },
    sasPhase: () => sas?.phase(),
    /** 照合の段階の作り物（`sas: "staged"`）: 今の観測の点と記録。 */
    sasPoint: () => point?.(),
    sasLog: () => {
      const { records, stopped } = readLedger();
      return { ...sasLog, records, stopped };
    },
    /** 照合の段階の作り物: 次の観測の点へ一つ進める。 */
    sasAdvance: () => {
      advance?.();
    },
    /** 次の照合済みで、相手の鍵（`onVerified`）を `sasPeer` まで渡さない。 */
    sasHoldPeer: () => {
      holdPeer = true;
    },
    sasPeer: () => {
      holdPeer = false;
      givePeer?.();
      givePeer = undefined;
    },
    /** 試行の終わり（リースの解放と `run` の返り）を `sasReleaseEnd` まで保つ。 */
    sasHoldEnd: () => {
      holdEnd = true;
    },
    sasReleaseEnd: () => {
      holdEnd = false;
      for (const finish of ends.splice(0)) finish();
    },
    /** 閉じた後の読み直し（`devices`）の答えを選ぶ。`hold` は `sasReleaseRecheck` まで返さない。 */
    sasRecheck: (kind: Recheck) => {
      recheck = kind;
    },
    sasReleaseRecheck: () => {
      releaseAll(rechecks, true);
    },
    /** 表示のための取り直し（`app.refresh(account)`）だけ、別のアカウントの一覧を返したことにする。 */
    sasDisplayMismatch: (on = "1") => {
      displayMismatch = on === "1";
    },
    /** 次の `reject()` は呼び出しの中で終わらず、次の機会に `kind`（理由、または `verified`）で終わる。 */
    sasRaceReject: (kind: AbortReason | "verified") => {
      raceReject = kind;
    },
  };

  /** 照合の段階の作り物（docs/ui-s5-plan.md 4.1 の観測の点ごとに止める）。 */
  function stagedSas(
    sid: string,
    name: string,
    ui: SasUi,
    signal: AbortSignal | undefined,
  ): Promise<BrowserOffer> {
    return new Promise((resolve, reject) => {
      let at: SasPoint = "P0";
      let view: SasView = {
        phase: "waiting",
        code: undefined,
        emoji: undefined,
        reason: undefined,
      };
      let ended = false;
      let unlock: (() => void) | undefined;
      let checks = 0;
      point = () => at;
      const show = (next: SasView): void => {
        view = next;
        ui.onView(next);
      };
      const stop = (cause: Error): void => {
        if (ended) return;
        ended = true;
        at = "ended";
        advance = undefined;
        ending(() => {
          unlock?.();
          reject(cause);
        });
      };
      const end = (reason: AbortReason): void => {
        if (ended) return;
        show({ ...view, phase: "aborted", reason });
        stop(new SasEnded(reason));
      };
      // 試行の signal が止まった（本物の形）: ドライバの前（P0〜P2）は止めた理由の物で、照合の画面（waiting〜
      // waiting-mac）はドライバが同期に `aborted:closed` を出してから、照合済み（V0〜V2）は結果が決まっているので
      // view を出さずに終わる。
      const aborted = (): void => {
        if (ended) return;
        writeLedger((ledger) => ({ ...ledger, stopped: ledger.stopped + 1 }));
        if (at === "waiting" || at === "comparing" || at === "waiting-mac") {
          end("closed");
          return;
        }
        const reason: unknown = signal?.reason;
        stop(at.startsWith("P") && reason instanceof Error ? reason : abortError());
      };
      // 既に止まった signal を受けた（S5a のゲートの nit）: 始めずに、その理由で終える。
      if (signal?.aborted === true) {
        aborted();
        return;
      }
      signal?.addEventListener("abort", aborted);
      const job: BrowserOffer = {
        pairs: SAS_PAIRS,
        finish: () => {
          log.finishCalls += 1;
          return new Promise<void>((done) => {
            ending(() => {
              unlock?.();
              done();
            });
          });
        },
        // 最初の確かめは、応答を保つ（`sasLog.completedCalls` が 1 になったのが、確かめを始めた通知）。`complete` で
        // 真を返し、試行の signal が止まれば本物（リースに結び付いた client）と同じ `AbortError` で終わる。
        completed: () => {
          sasLog.completedCalls += 1;
          checks += 1;
          if (checks === 1) return held(signal, confirming);
          return Promise.resolve(completed);
        },
      };
      const steps: Partial<Record<SasPoint, () => void>> = {
        // リース（本物の Web Lock）を取る。取れなければ「この端末で、別の追加や登録の準備がまだ終わっていません。…」。
        P0: () => {
          void navigator.locks
            .request(SAS_LOCK, { ifAvailable: true }, (lock) => {
              if (lock === null || ended) {
                stop(new RegistrationBusy());
                return Promise.resolve();
              }
              const lease = Promise.withResolvers<void>();
              unlock = () => {
                lease.resolve();
              };
              at = "P1";
              return lease.promise;
            })
            .catch((cause: unknown) => {
              stop(cause instanceof Error ? cause : new Error("ui-harness: lock failed"));
            });
        },
        // 記録の取引: 使ったコードなら断る。そうでなければ確定する（1 日の枠を使い、このコードを使ったことにする）。
        P1: () => {
          if (readLedger().used.includes(fingerprint(sid))) {
            stop(new SasStartRejected("used"));
            return;
          }
          writeLedger((ledger) => ({
            ...ledger,
            records: ledger.records + 1,
            used: [...ledger.used, fingerprint(sid)],
          }));
          at = "P2";
        },
        // 時計合わせと最初の中継の読み取りが済み、照合の画面に進む。
        P2: () => {
          sasLog.relay += 1;
          at = "waiting";
          ui.onControls({
            confirm: () => {
              if (!ended && view.phase === "comparing") {
                at = "waiting-mac";
                show({ ...view, phase: "waiting-mac" });
              }
              return Promise.resolve();
            },
            reject: () => {
              if (ended) return;
              const race = raceReject;
              if (race !== undefined) {
                raceReject = undefined;
                setTimeout(() => {
                  if (race === "verified") sas?.verify();
                  else end(race);
                }, 0);
                return;
              }
              sasLog.relayCancel += 1;
              end("cancelled");
            },
            remainingMs: () => 9 * 60_000,
          });
          show(view);
        },
        V0: () => {
          sasLog.starts += 1;
          at = "V1";
        },
        V1: () => {
          sasLog.starts += 1;
          at = "V2";
          enroll(NEW_DEVICE_KEY, "browser", name);
          resolve(job);
        },
      };
      advance = () => {
        if (!ended) steps[at]?.();
      };
      compare = () => {
        if (!ended && at === "waiting") {
          at = "comparing";
          show({ ...view, phase: "comparing", emoji: shownEmoji(EMOJI) });
        }
      };
      sas = {
        verify: () => {
          if (ended || at !== "waiting-mac") return;
          at = "V0";
          show({ ...view, phase: "verified" });
          verified(ui);
        },
        fail: end,
        phase: () => view.phase,
      };
    });
  }

  return {
    pairingInvite: (uri) => {
      if (!uri.startsWith("rime-pair:")) throw new Error("ui-harness: not an invite");
      return { device_key: KIT_KEY } as ReturnType<DeviceEnv["pairingInvite"]>;
    },
    addDevice: async (_account, _invite, name, kind, signal) => {
      log.addCalls += 1;
      remember(signal);
      if (kind === "recovery_kit") {
        await held(signal, kits);
        return {
          pairs: KIT_PAIRS,
          finish: () => {
            log.finishCalls += 1;
            return Promise.resolve();
          },
          completed: () => Promise.resolve(false),
        };
      }
      pendingName = name;
      completed = false;
      await held(signal, adds);
      return {
        finish: () => {
          log.finishCalls += 1;
          return Promise.resolve();
        },
        completed: () => Promise.resolve(completed),
      };
    },
    offerSas: (_account, sid, name, ui: SasUi, signal) => {
      log.sasCalls += 1;
      remember(signal);
      if (config.sas === "staged") return stagedSas(sid, name, ui, signal);
      return new Promise((resolve, reject) => {
        let view: SasView = {
          phase: "waiting",
          code: undefined,
          emoji: undefined,
          reason: undefined,
        };
        let ended = false;
        const show = (next: SasView): void => {
          view = next;
          ui.onView(next);
        };
        const end = (reason: AbortReason): void => {
          if (ended) return;
          ended = true;
          show({ ...view, phase: "aborted", reason });
          reject(new SasEnded(reason));
        };
        signal?.addEventListener("abort", () => {
          if (ended) return;
          // 照合の画面の間は、本物のドライバと同じく同期に `aborted:closed` を出してから終わる。
          if (["waiting", "comparing", "waiting-mac"].includes(view.phase)) {
            end("closed");
            return;
          }
          ended = true;
          reject(abortError());
        });
        sas = {
          verify: () => {
            if (ended || view.phase !== "waiting-mac") return;
            ended = true;
            show({ ...view, phase: "verified" });
            verified(ui);
            enroll(NEW_DEVICE_KEY, "browser", name);
            change(NEW_DEVICE_KEY, { pairs: activePairs(SAS_PAIRS) });
            resolve({
              pairs: SAS_PAIRS,
              finish: () => {
                log.finishCalls += 1;
                return Promise.resolve();
              },
              completed: () => Promise.resolve(true),
            });
          },
          fail: end,
          phase: () => view.phase,
        };
        ui.onControls({
          confirm: () => {
            if (!ended && view.phase === "comparing") show({ ...view, phase: "waiting-mac" });
            return Promise.resolve();
          },
          reject: () => {
            end("cancelled");
          },
          remainingMs: () => 9 * 60_000,
        });
        show(view);
        // 相手の応答が来て、絵文字の比べ合いに進む（試験が `devices.sasCompare()` で進める）。
        compare = () => {
          if (!ended && view.phase === "waiting")
            show({ ...view, phase: "comparing", emoji: shownEmoji(EMOJI) });
        };
      });
    },
    revokeDevice: async (api, key) => {
      log.revokeCalls += 1;
      if (mode === "http") return revokeDevice(api, key);
      await held(undefined, revokes);
      const kit = server?.devices.find((device) => device.device_key === key)?.kind;
      const state = kit === "recovery_kit" ? "revocation_pending" : "revoked";
      const grace = state === "revocation_pending" ? 72 * 3600 : 0;
      const at = Math.floor(Date.now() / 1000) + grace;
      change(key, { state, ...(grace > 0 ? { revocation_at: at } : {}) });
      return { state, effective_at: at, revoked_pairs: [] };
    },
    cancelRevocation: async (api, key) => {
      log.cancelCalls += 1;
      if (mode === "http") return cancelRevocation(api, key);
      await held(undefined, revokes);
      change(key, { state: "active" });
    },
    cancelTransfer: () => Promise.reject(new Error("ui-harness: no transfers")),
    // B1（t478）: 作り物の環境にはメインのデータベースが無い。追加の前の確かめは、いつも通る。
    databaseAnswers: () => Promise.resolve(true),
    // 閉じた後の読み直し（docs/ui-s5-plan.md 2.5）。作り物の「サーバ」の一覧を、選んだ答えに直して返す。
    devices: async () => {
      log.readCalls += 1;
      if (recheck === "hold") await held(undefined, rechecks);
      if (recheck === "fail") throw new ApiFailure("network");
      const list = structuredClone(server);
      if (list === undefined) throw new ApiFailure("network");
      const others = list.devices.filter((device) => device.device_key !== NEW_DEVICE_KEY);
      const entry: DeviceInfo = list.devices.find(
        (device) => device.device_key === NEW_DEVICE_KEY,
      ) ?? {
        device_key: NEW_DEVICE_KEY,
        name: pendingName,
        kind: "browser",
        state: "active",
        created_at: 1_790_000_100,
        pairs: [],
      };
      if (recheck === "mismatch") return { ...list, account_id: "f".repeat(64) };
      if (recheck === "absent") return { ...list, devices: others };
      if (recheck === "added")
        return {
          ...list,
          devices: [...others, { ...entry, state: "active", pairs: activePairs(SAS_PAIRS) }],
        };
      if (recheck === "peer-active")
        return {
          ...list,
          devices: [
            ...others,
            {
              ...entry,
              state: "active",
              pairs: activePairs({ user: "5".repeat(64), signer: "4".repeat(64) }),
            },
          ],
        };
      return list;
    },
    transfers: () =>
      Promise.resolve({ outgoing: [], incoming: [] } as unknown as Awaited<
        ReturnType<DeviceEnv["transfers"]>
      >),
  };
}

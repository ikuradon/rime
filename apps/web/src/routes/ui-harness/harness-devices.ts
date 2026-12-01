/* oxlint-disable typescript/no-unsafe-type-assertion, eslint/max-lines-per-function, eslint/max-lines -- 試験用のビルドだけの、作り物の端末の処理 */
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
 *
 * 招待コード・照合コードの値は記録しない（3.1 の「入れないもの」）。
 */
import type { DeviceInfo, DeviceKind, DeviceList } from "@rime/api-types";
import { cancelRevocation, revokeDevice } from "../../lib/account/revocation.ts";
import type { AbortReason, SasView } from "../../lib/pairing/sas-driver.ts";
import { shownEmoji } from "../../lib/pairing/emoji.ts";
import type { AppState, KitJob } from "../../lib/ui/app.svelte.ts";
import type { DeviceEnv } from "../../lib/ui/device-sheets.ts";
import { SasEnded, type SasUi } from "../../lib/ui/sas-flow.ts";
import { ApiFailure } from "../../lib/api/index.ts";
import { harnessHooks } from "./harness-state.svelte.ts";

export const NEW_DEVICE_KEY = "9".repeat(64);
export const KIT_KEY = "8".repeat(64);
const HOLD_REFRESH = "rimeUiHarnessHoldRefresh";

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

export function harnessDeviceEnv(app: AppState, mode: true | "http" | "fresh-list"): DeviceEnv {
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
  const refresh = async (): Promise<DeviceList | undefined> => {
    log.refreshCalls += 1;
    if (sessionStorage.getItem(HOLD_REFRESH) === "1") await held(undefined, refreshes);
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
      publish();
    },
    kitReady: () => {
      enroll(KIT_KEY, "recovery_kit", "作り物のキット");
      change(KIT_KEY, { state: "enrolling" });
      publish();
      releaseAll(kits, true);
    },
    publish: (result: "published" | "expired") => {
      if (result === "published") change(KIT_KEY, { state: "active" });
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
  };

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
      return new Promise((resolve, reject) => {
        let view: SasView = { phase: "waiting", sid, emoji: undefined, reason: undefined };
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
          ended = true;
          reject(abortError());
        });
        sas = {
          verify: () => {
            if (ended || view.phase !== "waiting-mac") return;
            ended = true;
            show({ ...view, phase: "verified" });
            enroll(NEW_DEVICE_KEY, "browser", name);
            resolve({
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
      change(key, {
        state,
        ...(state === "revocation_pending"
          ? { revocation_at: Math.floor(Date.now() / 1000) + 72 * 3600 }
          : {}),
      });
      return { state, effective_at: 0, revoked_pairs: [] };
    },
    cancelRevocation: async (api, key) => {
      log.cancelCalls += 1;
      if (mode === "http") return cancelRevocation(api, key);
      await held(undefined, revokes);
      change(key, { state: "active" });
    },
    cancelTransfer: () => Promise.reject(new Error("ui-harness: no transfers")),
    transfers: () =>
      Promise.resolve({ outgoing: [], incoming: [] } as unknown as Awaited<
        ReturnType<DeviceEnv["transfers"]>
      >),
  };
}

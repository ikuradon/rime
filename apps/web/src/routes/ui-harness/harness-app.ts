/* oxlint-disable typescript/no-unsafe-type-assertion, import/max-dependencies -- 試験用のビルドだけの、作り物のアカウント */
/**
 * UI-S2 の本物の入口（ホーム・端末・通知の設定・診断）を、サーバと rime-wasm なしで動かすための作り物の起動
 * （docs/ui-sheets.md 6.3 の UI-S2 のゲート）。`VITE_RIME_UI_HARNESS=1` のビルドだけに入る。
 *
 * 試験が `sessionStorage` の `rimeUiHarnessApp` に設定（JSON）を置いたときだけ、`app.init()` の代わりに、決めた
 * 段階（`ready`・`none`・`failed`）へ進める。起動中（`loading`）の長さは `bootMs`（既定 0）で決めるか、
 * `hold: true` で試験が `globalThis.rimeUiHarness.finishBoot()` を呼ぶまで待たせる。設定が無ければ今のまま
 * `app.init()` を呼ぶ（S1 の試しのページの試験と同じ）。
 *
 * 作り物のアカウントは版 1（`protocol: 1`）で、承認の見張り（版 2 だけ）は動かない。
 * `clients.shared` のときだけ版 2 にする（承認の見張りは、空の承認待ちの箱を読むだけ）。
 * `devices: "http"` は要求の時間切れを試すために `ApiClient` を使う。
 * `approvals: true` も版 2 にし、承認の見張りが読む箱を持たせる。試験が箱に行を置き、照合は箱の行に合う答えを
 * 返す（R1d-2 本体。`harness-approvals.ts`）。
 */
import type { DeviceInfo, DeviceList } from "@rime/api-types";
import { ApiClient } from "../../lib/api/index.ts";
import { Connection } from "../../lib/storage/connection.ts";
import type { PermissionLog } from "../../lib/sync/index.ts";
import type { Account } from "../../lib/ui/account-flow.ts";
import type { AppState } from "../../lib/ui/app.svelte.ts";
import { useHarnessClientEnv } from "../../lib/ui/client-sheets.ts";
import { useHarnessConnectEnv } from "../../lib/ui/connect-flow.svelte.ts";
import { useHarnessDeviceEnv } from "../../lib/ui/device-sheets.ts";
import { WorkerDiagnostics } from "../../lib/worker/diagnostics.ts";
import { harnessClientEnv, SIGNER, USER, type HarnessClientsConfig } from "./harness-clients.ts";
import { harnessConnectEnv, type HarnessConnectConfig } from "./harness-connect.ts";
import { harnessDeviceEnv, type HarnessDevicesConfig } from "./harness-devices.ts";
import {
  harnessApprovalLog,
  harnessApprovalRequest,
  installApprovalHooks,
} from "./harness-approvals.ts";
import { harnessHooks } from "./harness-state.svelte.ts";

interface HarnessAppConfig {
  phase: "ready" | "none" | "failed";
  /** 起動中（`loading`）の長さ（ミリ秒）。 */
  bootMs?: number;
  /** 試験が `finishBoot()` を呼ぶまで起動中のまま待つ。 */
  hold?: boolean;
  /** 有効な復旧キットの数。 */
  kits?: number;
  /** 接続のシートの処理を作り物にする（`harness-connect.ts`）。 */
  connect?: HarnessConnectConfig;
  /** 端末のシートの処理（追加・照合・失効・復旧キット）を作り物にする（`harness-devices.ts`）。 */
  devices?: boolean | "http" | "fresh-list";
  /**
   * 接続アプリのページの処理（一覧・承認・縮小・切断・再開）を作り物にする（`harness-clients.ts`）。作り物の
   * アカウントに、ページが読む signer・user の鍵と、`shared` なら版 2 を足す。
   */
  clients?: HarnessClientsConfig;
  /** 端末の照合の作り物の形（`devices` と一緒に使う。`staged` は観測の点ごとに止める。UI-S5a）。 */
  sas?: HarnessDevicesConfig["sas"];
  /** 版 2 の承認の見張りを、試験が行を置く承認待ちの箱で動かす（R1d-2 本体）。 */
  approvals?: boolean;
}

const KEY = "rimeUiHarnessApp";
const self = "1".repeat(64);
let started = false;

function readConfig(): HarnessAppConfig | undefined {
  try {
    const raw = sessionStorage.getItem(KEY);
    return raw === null ? undefined : (JSON.parse(raw) as HarnessAppConfig);
  } catch {
    return undefined;
  }
}

function device(key: string, kind: DeviceInfo["kind"], name: string): DeviceInfo {
  return { device_key: key, name, kind, state: "active", created_at: 1_790_000_000, pairs: [] };
}

function failing(): Promise<never> {
  return Promise.reject(new Error("ui-harness: no server"));
}

function fakeAccount(config: HarnessAppConfig, log: PermissionLog | undefined): Account {
  const clients = config.clients;
  const useHttp = config.devices === "http";
  const approvals = config.approvals === true;
  const protocol = clients?.shared === true || approvals ? 2 : 1;
  // 照合の段階の作り物（UI-S5a の N13）: R1c で着く確認ページ（版 1）が承認の箱を開けるよう、保存だけを持たせる。
  // 版 2 の承認の見張りも、この保存の承認待ちの箱を読む。
  const db =
    config.sas === "staged" || approvals || clients?.shared === true ? new Connection() : undefined;
  const api = {
    protocol,
    origin: location.origin,
    now: () => Math.floor(Date.now() / 1000),
    request:
      approvals && db !== undefined ? harnessApprovalRequest(db, "a".repeat(64), self) : failing,
    withRequestTimeout: () => api,
    withSignal: () => api,
    interruptOnAbort: () => api,
  };
  const signer = { publicKey: self, signRequest: () => "test" };
  const account = {
    accountId: "a".repeat(64),
    key: { publicKey: self },
    api: useHttp ? new ApiClient(location.origin, protocol, signer) : api,
  };
  const staged = db === undefined ? {} : { rt: { db } };
  if (clients === undefined) {
    const read = approvals ? { log: harnessApprovalLog() } : {};
    return { ...account, ...staged, ...read } as unknown as Account;
  }
  // 接続アプリのページの `settings()` が読む鍵と、版 2 の承認の見張りが読む保存（空の承認待ちの箱）。
  return {
    ...account,
    // 作り物の権限ログ（ブロック・切断の追記と、結果不明の印の「確かめる」が読む。UI-S6b）。
    log: log ?? {},
    identity: { signer: { groupKey: SIGNER }, user: { groupKey: USER } },
    ...staged,
  } as unknown as Account;
}

function fakeList(kits: number): DeviceList {
  return {
    account_id: "a".repeat(64),
    user_key: "b".repeat(64),
    signer_key: "c".repeat(64),
    devices: [
      device(self, "browser", "試しの端末"),
      ...Array.from({ length: kits }, (_, index) =>
        device(
          String(index + 2)
            .repeat(64)
            .slice(0, 64),
          "recovery_kit",
          `キット ${index + 1}`,
        ),
      ),
    ],
  };
}

function finish(app: AppState, config: HarnessAppConfig): void {
  if (app.phase !== "loading") return;
  if (config.phase === "ready") {
    if (config.connect !== undefined) useHarnessConnectEnv(harnessConnectEnv(config.connect));
    const list = fakeList(config.kits ?? 0);
    const clients = config.clients === undefined ? undefined : harnessClientEnv(config.clients);
    if (clients !== undefined) useHarnessClientEnv(clients.env);
    app.account = fakeAccount(config, clients?.log);
    app.list = list;
    app.publishedMembers = new Set(list.devices.map((entry) => entry.device_key));
    app.persistent = true;
    app.push = "granted";
    if (config.devices !== undefined && config.devices !== false)
      useHarnessDeviceEnv(
        harnessDeviceEnv(app, config.devices, config.sas === undefined ? {} : { sas: config.sas }),
      );
    // サーバーの無い作り物でも、一覧は読めたことにする（読めない一覧は、今の状態として出さない）。
    else app.refresh = () => Promise.resolve(app.list);
    app.phase = "ready";
  } else if (config.phase === "failed") {
    app.failure = "試しの起動の失敗";
    app.phase = "failed";
  } else {
    app.phase = "none";
  }
}

/** ルート（`+layout.svelte`）が `app.init()` の代わりに呼ぶ。 */
export async function startHarnessApp(app: AppState): Promise<void> {
  const config = readConfig();
  if (config === undefined) {
    await app.init();
    return;
  }
  if (started) return;
  started = true;
  const hooks = harnessHooks();
  hooks["finishBoot"] = () => {
    finish(app, config);
  };
  // 表示中の失効（端末の一覧の更新で失効が確定したとき。`app.svelte.ts` の `refresh` と同じ入口）。
  hooks["revoke"] = () => {
    app.markRevoked();
  };
  // 診断の記録を一件置く（アカウントが使えない端末でも、保存した記録を読めることを確かめる）。
  hooks["recordDiagnostic"] = async () => {
    const db = new Connection();
    try {
      const diagnostics = new WorkerDiagnostics(db);
      diagnostics.local("approval-landed", { job: "d".repeat(64) });
      await diagnostics.flush();
    } finally {
      db.close();
    }
  };
  if (config.approvals === true) installApprovalHooks();
  if (config.hold === true) return;
  setTimeout(() => {
    finish(app, config);
  }, config.bootMs ?? 0);
}

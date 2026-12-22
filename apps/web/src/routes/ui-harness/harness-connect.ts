/**
 * 接続のシートの本物の入口の試験（docs/ui-sheets.md 6.3 の UI-S3 のゲート）で使う、作り物の接続の処理。
 * `VITE_RIME_UI_HARNESS=1` のビルドだけに入る。サーバ・中継・rime-wasm は使わない。
 *
 * - 「つなぐ」の送信は、試験が `rimeUiHarness.finishConnect(kind)` を呼ぶまで終わらない（送信中のガードを見る）。
 * - 版 2（`shared: true`）の保存した結果は `sessionStorage` に置き、再読み込みの後も `list`・`check` で読める
 *   （保存した結果が出ることを見る）。
 * - bunker URI は作り物（`secret=` の値は、URL・記録に出ないことを試験で確かめるための目印）。
 */
import type { OutboundStatus } from "../../lib/signer/outbound-results.ts";
import type { ConnectEnv, ConnectSigner, OutboundPort } from "../../lib/ui/connect-flow.svelte.ts";
import type { PermissionsV2 } from "../../lib/sync/types.ts";
import type { BunkerStatus } from "../../lib/ui/bunker-status.ts";
import { harnessHooks } from "./harness-state.svelte.ts";

export interface HarnessConnectConfig {
  /** 共有（API 版 2）として、QR・貼り付けの接続と保存した結果を使う。 */
  shared?: boolean;
}

export type HarnessConnectResult =
  | "completed"
  | "released"
  | "needs_input"
  | "unknown"
  | "checking";

const STORE = "rimeUiHarnessOutbound";
export const HARNESS_BUNKER_SECRET = "harness-bunker-secret";

function load(): Record<string, OutboundStatus> {
  try {
    const raw = sessionStorage.getItem(STORE);
    // 試験用のビルドの中だけの値（この部品が `save` で書いた形）。
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- 自分で書いた形をそのまま読む
    const parsed = (raw === null ? {} : JSON.parse(raw)) as Record<string, OutboundStatus> | null;
    return parsed ?? {};
  } catch {
    return {};
  }
}

function save(client: string, status: OutboundStatus): void {
  sessionStorage.setItem(STORE, JSON.stringify({ ...load(), [client]: status }));
}

function clientOf(uri: string): string {
  return new URL(uri.replace(/^nostrconnect:\/\//u, "https://")).hostname;
}

function outcome(kind: HarnessConnectResult): OutboundStatus {
  const deadline = Math.floor(Date.now() / 1000) + 60;
  if (kind === "completed") return { kind, eventId: "e".repeat(64), deadline };
  if (kind === "released") return { kind };
  return { kind, deadline };
}

/** 期限を過ぎた未確定の結果は `unknown`（本物の署名器の `status` と同じ分け方。`outbound-results.ts`）。 */
function current(status: OutboundStatus): OutboundStatus {
  const pending =
    status.kind === "checking" || status.kind === "needs_input" || status.kind === "busy";
  if (!pending || !("deadline" in status)) return status;
  return Math.floor(Date.now() / 1000) >= status.deadline
    ? { kind: "unknown", deadline: status.deadline }
    : status;
}

/** 保存した結果の期限を過ぎたことにする（試験の時間を進める代わり）。 */
function expireAll(): void {
  const past = Math.floor(Date.now() / 1000) - 1;
  const stored = load();
  for (const [client, status] of Object.entries(stored))
    if ("deadline" in status) stored[client] = { ...status, deadline: past };
  sessionStorage.setItem(STORE, JSON.stringify(stored));
}

interface FakeOutboundOptions {
  /** 送信を試験が終えるまで保つ。 */
  held: () => Promise<HarnessConnectResult>;
  /** 照会のたびに呼ぶ。 */
  counted: () => void;
  /** `list` の答えを、試験が離すまで保つ。 */
  gate: () => Promise<void>;
  /** 真なら `check` は `busy`（本物の署名器が同じ接続先のロックを取れないとき）。 */
  busy: () => boolean;
}

/** 保存した結果の照会と版 2 の接続。 */
function fakeOutbound({ held, counted, gate, busy }: FakeOutboundOptions): OutboundPort {
  return {
    list: async () => {
      counted();
      await gate();
      return Object.keys(load());
    },
    check: (client) => {
      counted();
      if (busy()) return Promise.resolve({ kind: "busy" });
      const status = load()[client];
      return Promise.resolve(status === undefined ? { kind: "missing" } : current(status));
    },
    // 期限の後の接続一覧の照会は、この試験では使わない（照会できないとして扱う）。
    // oxlint-disable-next-line unicorn/no-useless-undefined -- 照会の結果が無いことを返す
    review: () => Promise.resolve(undefined),
    connect: async (uri) => {
      const client = clientOf(uri);
      const result = outcome(await held());
      save(client, result);
      return result;
    },
  };
}

/** 照会を `busy` にする仕掛け（差し戻し 3: 完了を出した後の照会がロックを取れない）。 */
function busyChecks(hooks: Record<string, unknown>): () => boolean {
  let busy = false;
  hooks["busyChecks"] = () => {
    busy = true;
  };
  return () => busy;
}

/** `list` を保つ仕掛け（差し戻し 2 の F6: 一覧の読み取りを待つ間にシートを閉じる）。返した関数を `list` が待つ。 */
function listGate(hooks: Record<string, unknown>): () => Promise<void> {
  let gate: PromiseWithResolvers<void> | undefined;
  hooks["holdList"] = () => {
    gate = Promise.withResolvers<void>();
  };
  hooks["releaseList"] = () => {
    gate?.resolve();
    gate = undefined;
  };
  return () => gate?.promise ?? Promise.resolve();
}

/** 作った bunker URI の様子（docs/ui-sheets.md 4.5）。本物なら確かめた権限ログから読むが、ここでは試験が決める。 */
function bunkerHooks(hooks: Record<string, unknown>) {
  const waiting: BunkerStatus = { kind: "waiting", expiresAt: 4_102_444_800, remaining: 600 };
  let status: BunkerStatus = waiting;
  let scope: PermissionsV2 | undefined;
  hooks["bunkerStatus"] = (next: BunkerStatus) => {
    status = next;
  };
  hooks["bunkerScope"] = () => scope;
  return {
    read: () => Promise.resolve(status),
    create: (chosen?: PermissionsV2) => {
      scope = chosen;
      status = waiting;
      return Promise.resolve(
        `bunker://${"c".repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=${HARNESS_BUNKER_SECRET}`,
      );
    },
    cancel: () => {
      status = { kind: "gone" };
      return Promise.resolve();
    },
  };
}

export function harnessConnectEnv(config: HarnessConnectConfig): ConnectEnv {
  let calls = 0;
  // 保存した結果の照会（`list`・`check`）の回数。本物の `check` は、未確定の予約を送り直すことがある（F4）。
  let checks = 0;
  const waiting: ((kind: HarnessConnectResult) => void)[] = [];
  const hooks = harnessHooks();
  hooks["connectCalls"] = () => calls;
  hooks["outboundChecks"] = () => checks;
  hooks["finishConnect"] = (kind: HarnessConnectResult) => {
    for (const finish of waiting.splice(0)) finish(kind);
  };
  const held = (): Promise<HarnessConnectResult> => {
    calls += 1;
    return new Promise((resolve) => {
      waiting.push(resolve);
    });
  };
  hooks["expireOutbound"] = expireAll;
  const bunker = bunkerHooks(hooks);
  const outbound = fakeOutbound({
    held,
    counted: () => {
      checks += 1;
    },
    gate: listGate(hooks),
    busy: busyChecks(hooks),
  });
  const signer: ConnectSigner = {
    createBunkerUri: bunker.create,
    cancelBunkerUri: bunker.cancel,
    connectOutbound: async () => {
      const kind = await held();
      return { kind: kind === "completed" ? "completed" : "failed" };
    },
    sharedOutbound: outbound,
  };
  return {
    shared: () => config.shared === true,
    signer: () => signer,
    bunkerStatus: bunker.read,
  };
}

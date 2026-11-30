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
import { harnessHooks } from "./harness-state.svelte.ts";

export interface HarnessConnectConfig {
  /** 共有（API 版 2）として、QR・貼り付けの接続と保存した結果を使う。 */
  shared?: boolean;
}

export type HarnessConnectResult = "completed" | "released" | "needs_input" | "unknown";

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

/** 保存した結果の照会と版 2 の接続。`held` は送信を試験が終えるまで保つ。照会のたびに `counted` を呼ぶ。 */
function fakeOutbound(
  held: () => Promise<HarnessConnectResult>,
  counted: () => void,
): OutboundPort {
  return {
    list: () => {
      counted();
      return Promise.resolve(Object.keys(load()));
    },
    check: (client) => {
      counted();
      return Promise.resolve(load()[client] ?? { kind: "missing" });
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
  const outbound = fakeOutbound(held, () => {
    checks += 1;
  });
  const signer: ConnectSigner = {
    createBunkerUri: () =>
      Promise.resolve(
        `bunker://${"c".repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=${HARNESS_BUNKER_SECRET}`,
      ),
    connectOutbound: async () => {
      const kind = await held();
      return { kind: kind === "completed" ? "completed" : "failed" };
    },
    sharedOutbound: outbound,
  };
  return {
    shared: () => config.shared === true,
    outboundEnabled: () => true,
    signer: () => signer,
  };
}

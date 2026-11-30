/* oxlint-disable typescript/no-unsafe-type-assertion -- the flow reads only part of the account */
// 接続の送信中に、この端末が失効し、同じ文書のまま別のアカウントを登録した（docs/ui-sheets.md 4.2 の接続の行。
// L107 の I1）。前のアカウントの送信の結果（版 1 の文）を、新しいアカウントのページに出さない（版 2 と同じ照合）。
import { flushSync } from "svelte";
import { afterEach, expect, test, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  finish: undefined as ((outcome: { kind: string } | Error) => void) | undefined,
}));

vi.mock("./app.svelte.ts", async () => {
  const { testApp } = await import("./connect-account-test-support.svelte.ts");
  return { app: testApp };
});
vi.mock("./signer.ts", () => ({
  pageSigner: () => ({
    connectOutbound: () =>
      new Promise<{ kind: string }>((resolve, reject) => {
        mocks.finish = (outcome) => {
          if (outcome instanceof Error) reject(outcome);
          else resolve(outcome);
        };
      }),
  }),
}));

import { testApp } from "./connect-account-test-support.svelte.ts";
import { CONNECTED, createConnectFlow, type ConnectFlow } from "./connect-flow.svelte.ts";

const code = `nostrconnect://${"a".repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=s&name=App`;
const account = (id: string): unknown => ({ accountId: id, api: { now: () => 200, protocol: 1 } });

let stopRoot: (() => void) | undefined;

afterEach(() => {
  stopRoot?.();
  stopRoot = undefined;
  mocks.finish = undefined;
});

function start(): ConnectFlow {
  let flow: ConnectFlow | undefined;
  stopRoot = $effect.root(() => {
    flow = createConnectFlow();
  });
  flushSync();
  if (flow === undefined) throw new Error("flow was not created");
  return flow;
}

/** 送信を始め、送っている間に失効と再登録を起こす。返すのは送信の終わり（`await` で待たないよう包む）。 */
async function sendThenReregister(flow: ConnectFlow): Promise<{ sending: Promise<void> }> {
  flow.pasted = code;
  flow.inspect();
  const sending = flow.connect();
  expect(flow.sending).toBe(true);
  await vi.waitFor(() => {
    expect(mocks.finish).toBeDefined();
  });
  // 送信中に失効（表示中の失効と同じ入口）し、同じ文書のまま別のアカウントを登録した。
  testApp.phase = "revoked";
  testApp.account = undefined;
  flushSync();
  testApp.account = account("b");
  testApp.phase = "ready";
  flushSync();
  return { sending };
}

test.each([
  ["完了（つながりました）", { kind: "completed" }],
  ["未完了（つなげませんでした）", { kind: "unknown" }],
  ["失敗（理由の文）", new Error("offline")],
] as const)(
  "版 1: 送信中に失効と再登録が起きたら、前の送信の結果（%s）を新しいアカウントに出さない",
  async (_name, outcome) => {
    testApp.phase = "ready";
    testApp.account = account("a");
    const flow = start();
    const { sending } = await sendThenReregister(flow);
    mocks.finish?.(outcome);
    await sending;
    flushSync();
    expect(flow.sending).toBe(false);
    expect(flow.outcome).toBeUndefined();
    expect(flow.results).toEqual({});
  },
);

test("版 1: アカウントが替わらなければ、送信の結果は今のとおり出る（照合が結果を消さない）", async () => {
  testApp.phase = "ready";
  testApp.account = account("a");
  const flow = start();
  flow.pasted = code;
  flow.inspect();
  const sending = flow.connect();
  await vi.waitFor(() => {
    expect(mocks.finish).toBeDefined();
  });
  mocks.finish?.({ kind: "completed" });
  await sending;
  expect(flow.outcome).toEqual({ tone: "success", text: CONNECTED });
});

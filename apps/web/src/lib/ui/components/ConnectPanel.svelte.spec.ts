/* oxlint-disable typescript/no-unsafe-type-assertion -- the sheet reads only part of its controller */
// 接続のシートの文と、ページが持つ状態（docs/ui-sheets.md 4.1・4.2 の接続の行、6.1 の UI-S3）。開閉・履歴・焦点は
// Playwright（e2e/sheet-connect.spec.ts）で見る。今の画面の試験（routes/connect/page.svelte.spec.ts）は中身を見る。
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { SheetController } from "../sheet/controller.svelte.ts";
import { installDialogShim } from "./dialog-test-support.ts";

const mocks = vi.hoisted(() => ({
  finish: undefined as ((kind: string) => void) | undefined,
  createBunkerUri: vi.fn<() => Promise<string>>(),
}));

vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));
vi.mock("../app.svelte.ts", () => ({
  app: { phase: "ready", account: { accountId: "aa", api: { now: () => 200, protocol: 1 } } },
}));
vi.mock("../signer.ts", () => ({
  pageSigner: () => ({
    createBunkerUri: mocks.createBunkerUri,
    connectOutbound: () =>
      new Promise<{ kind: string }>((resolve) => {
        mocks.finish = (kind) => {
          resolve({ kind });
        };
      }),
  }),
}));

import {
  BUNKER_PENDING_NOTICE,
  createConnectFlow,
  SENDING_GUARD,
  type ConnectFlow,
} from "../connect-flow.svelte.ts";
import { app } from "../app.svelte.ts";
import { BUNKER_URI_MS } from "../storage-stall.ts";
import ConnectPanel from "./ConnectPanel.svelte";
import ConnectResults from "./ConnectResults.svelte";

const controller = {
  guarded: false,
  guard: null,
  notice: null,
  confirming: null,
  raise: 0,
  requestClose: vi.fn<(source: string) => void>(),
} as unknown as SheetController;
const code = `nostrconnect://${"a".repeat(64)}?relay=wss%3A%2F%2Frelay.example&secret=s&name=App`;

let restore: () => void;
let stopRoot: () => void;
let flow: ConnectFlow;

beforeEach(() => {
  restore = installDialogShim();
  mocks.createBunkerUri.mockResolvedValue("bunker://x?secret=bunker-secret");
  stopRoot = $effect.root(() => {
    flow = createConnectFlow();
  });
});
afterEach(() => {
  cleanup();
  stopRoot();
  restore();
  document.body.removeAttribute("style");
  vi.clearAllMocks();
});

async function startSending(): Promise<void> {
  const sheet = screen.getByRole("dialog", { name: "アプリをつなぐ" });
  await fireEvent.input(within(sheet).getByLabelText("nostrconnect://"), {
    target: { value: code },
  });
  await fireEvent.click(within(sheet).getByRole("button", { name: "内容を確かめる" }));
  await fireEvent.click(await within(sheet).findByRole("button", { name: /^つなぐ（最小）/u }));
  await waitFor(() => {
    expect(flow.sending).toBe(true);
  });
}

test("送信中だけガード。確かめの窓は「閉じますか？」で、何が続くか・どこで確かめるかを一文で言う（L99）", async () => {
  render(ConnectPanel, { flow, controller });
  expect(flow.guard).toBeNull();
  await startSending();
  expect(flow.guard).toBe(SENDING_GUARD);
  expect(SENDING_GUARD).toMatchObject({
    title: "閉じますか？",
    body: "この接続の試行は、閉じても止まるとは限りません。結果は、この画面と「接続アプリ」で確かめられます。",
    stay: "シートに戻る",
    leave: "閉じる",
    closeLabel: "閉じる…",
  });
  // 止まらない操作を「中止」と呼ばない。止める処理も持たない（中止の手段が無い。4.2）。
  expect(Object.values(SENDING_GUARD).join("")).not.toMatch(/中止/u);
  expect(SENDING_GUARD.stop).toBeUndefined();
  mocks.finish?.("completed");
  await waitFor(() => {
    expect(flow.guard).toBeNull();
  });
});

test("bunker URI は閉じると消えると言い、閉じたら消す。送信と結果はページに残る", async () => {
  const view = render(ConnectPanel, { flow, controller });
  const sheet = screen.getByRole("dialog", { name: "アプリをつなぐ" });
  await fireEvent.click(within(sheet).getByRole("button", { name: "bunker URI を作る" }));
  expect(await within(sheet).findByDisplayValue("bunker://x?secret=bunker-secret")).toBeTruthy();
  expect(
    within(sheet).getByText(
      "閉じると、この URI はもう表示しません。使う前に閉じたときは、作り直してください。",
    ),
  ).toBeTruthy();
  await startSending();
  view.unmount();
  expect(flow.bunker).toBe("");
  expect(flow.pasted).toBe("");
  expect(flow.confirmed).toBeUndefined();
  expect(flow.sending).toBe(true);
  mocks.finish?.("failed");
  await waitFor(() => {
    expect(flow.outcome?.tone).toBe("error");
  });
});

test("閉じる前に始めた bunker URI の作成の結果は、閉じたあとに出さない", async () => {
  const pending = Promise.withResolvers<string>();
  mocks.createBunkerUri.mockReturnValue(pending.promise);
  const view = render(ConnectPanel, { flow, controller });
  await fireEvent.click(screen.getByRole("button", { name: "bunker URI を作る" }));
  view.unmount();
  pending.resolve("bunker://late?secret=late");
  await waitFor(() => {
    expect(flow.busy).toBe(false);
  });
  expect(flow.bunker).toBe("");
});

test("ページの結果: 送信中の様子・送信の結果と「開く」。シートの中では「開く」を出さない", async () => {
  const opened = vi.fn<() => void>();
  const panel = render(ConnectPanel, { flow, controller });
  await startSending();
  panel.unmount();
  render(ConnectResults, { flow, onOpen: opened });
  const results = screen.getByTestId("connect-results");
  expect(within(results).getByText("接続を送っています…")).toBeTruthy();
  mocks.finish?.("completed");
  expect(
    await within(results).findByText("つながりました。クライアントの画面で確かめてください。"),
  ).toBeTruthy();
  expect(within(results).queryByText("接続を送っています…")).toBeNull();
  await fireEvent.click(within(results).getByRole("button", { name: "開く" }));
  expect(opened).toHaveBeenCalledTimes(1);
  cleanup();
  // シートの中の結果の欄は、送信の結果の文（シートの上に出す）も「開く」も持たない。
  render(ConnectResults, { flow });
  expect(screen.queryByRole("button", { name: "開く" })).toBeNull();
  expect(screen.queryByText(/つながりました/u)).toBeNull();
});

test("同じ文書のホームと一覧の状態は、送信と結果を分け合う（差し戻し 1 の F1）", async () => {
  let other: ConnectFlow | undefined;
  const stopOther = $effect.root(() => {
    other = createConnectFlow();
  });
  try {
    const panel = render(ConnectPanel, { flow, controller });
    await startSending();
    panel.unmount();
    // 別のページの状態からも、送っている間は次の送信へ進めない。
    expect(other?.sending).toBe(true);
    expect(other?.busy).toBe(true);
    expect(other?.guard).toBe(SENDING_GUARD);
    mocks.finish?.("completed");
    await waitFor(() => {
      expect(other?.outcome?.text).toBe("つながりました。クライアントの画面で確かめてください。");
    });
    expect(other?.busy).toBe(false);
  } finally {
    stopOther();
  }
});

// B1 (t442 option 5, t443): the bunker secret is a Writer-owned log write that can wait for ever (behind a frozen
// holder of the main database, the Writer lock or the network). The button's busy wait ends at its own bound; no
// second issuance starts while the first is outstanding, and its late URI speaks only where it was asked for.
test("「URI を作る」 that does not finish: busy ends at 4 s, no second issuance, and a late URI keeps a later error", async () => {
  const pending = Promise.withResolvers<string>();
  mocks.createBunkerUri.mockReturnValue(pending.promise);
  render(ConnectPanel, { flow, controller });
  const make = screen.getByRole<HTMLButtonElement>("button", { name: "bunker URI を作る" });
  const started = performance.now();
  await fireEvent.click(make);
  expect(flow.busy).toBe(true);
  const notice = await screen.findByTestId("bunker-pending", {}, { timeout: 6000 });
  const waited = performance.now() - started;
  expect(waited).toBeGreaterThanOrEqual(BUNKER_URI_MS - 100);
  expect(waited).toBeLessThan(BUNKER_URI_MS + 1500);
  expect(notice.textContent).toBe(BUNKER_PENDING_NOTICE);
  expect(flow.busy).toBe(false);
  expect(make.disabled).toBe(true);
  await flow.makeBunker();
  expect(mocks.createBunkerUri).toHaveBeenCalledOnce();

  // A later action's error is not cleared by the late URI.
  flow.pasted = "not a uri";
  flow.inspect();
  const later = flow.error;
  expect(later).not.toBe("");
  pending.resolve("bunker://late?secret=late");
  await waitFor(() => {
    expect(flow.bunker).toBe("bunker://late?secret=late");
  });
  expect(flow.error).toBe(later);
  expect(screen.queryByTestId("bunker-pending")).toBeNull();
  expect(make.disabled).toBe(false);
}, 12_000);

test("a late bunker URI is not shown once the account has changed", async () => {
  const pending = Promise.withResolvers<string>();
  mocks.createBunkerUri.mockReturnValue(pending.promise);
  render(ConnectPanel, { flow, controller });
  await fireEvent.click(screen.getByRole("button", { name: "bunker URI を作る" }));
  await screen.findByTestId("bunker-pending", {}, { timeout: 6000 });
  const before = app.account;
  app.account = { ...before } as typeof app.account;
  try {
    pending.resolve("bunker://other?secret=other");
    await waitFor(() => {
      expect(flow.bunkerPending).toBe(false);
    });
    expect(flow.bunker).toBe("");
  } finally {
    app.account = before;
  }
}, 12_000);

/** Another page's flow in the same document (the home and the connected-app list each make one). */
function secondFlow(): { other: ConnectFlow; stop: () => void } {
  const made: ConnectFlow[] = [];
  const stop = $effect.root(() => {
    made.push(createConnectFlow());
  });
  const [other] = made;
  if (other === undefined) throw new Error("no second flow");
  return { other, stop };
}

// B1 (t443 rework 2): the outstanding issuance belongs to the account, not to one flow: the home and the connected-app
// list each make a flow, and the second never starts a second bunker secret while the first call is unsettled.
test("a second flow (another page) starts no bunker URI while the first flow's call is unsettled", async () => {
  const pending = Promise.withResolvers<string>();
  mocks.createBunkerUri.mockReturnValue(pending.promise);
  const { other, stop: stopOther } = secondFlow();
  try {
    const first = flow.makeBunker();
    render(ConnectPanel, { flow: other, controller });
    const make = screen.getByRole<HTMLButtonElement>("button", { name: "bunker URI を作る" });
    expect(other.bunkerPending).toBe(true);
    expect(make.disabled).toBe(true);
    expect(screen.getByTestId("bunker-pending").textContent).toBe(BUNKER_PENDING_NOTICE);
    await other.makeBunker();
    await fireEvent.click(make);
    expect(mocks.createBunkerUri).toHaveBeenCalledOnce();

    pending.resolve("bunker://first?secret=first");
    await first;
    await waitFor(() => {
      expect(make.disabled).toBe(false);
    });
    expect(screen.queryByTestId("bunker-pending")).toBeNull();
    expect(flow.bunker).toBe("bunker://first?secret=first");
    expect(other.bunker).toBe("");
  } finally {
    stopOther();
  }
});

// t450 (t449 M14): a call that failed is over, so nothing about it stays pending.
test("a bunker URI that fails after the wait leaves no 「まだ終わっていません」 and can be asked again", async () => {
  const pending = Promise.withResolvers<string>();
  mocks.createBunkerUri.mockReturnValueOnce(pending.promise);
  render(ConnectPanel, { flow, controller });
  const make = screen.getByRole<HTMLButtonElement>("button", { name: "bunker URI を作る" });
  await fireEvent.click(make);
  await screen.findByTestId("bunker-pending", {}, { timeout: 6000 });
  pending.reject(new Error("failed"));
  await waitFor(() => {
    expect(flow.error).not.toBe("");
  });
  expect(flow.bunkerPending).toBe(false);
  expect(screen.queryByTestId("bunker-pending")).toBeNull();
  expect(make.disabled).toBe(false);
  mocks.createBunkerUri.mockResolvedValueOnce("bunker://again?secret=again");
  await fireEvent.click(make);
  await waitFor(() => {
    expect(flow.bunker).toBe("bunker://again?secret=again");
  });
}, 12_000);

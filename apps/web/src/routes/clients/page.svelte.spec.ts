/* oxlint-disable eslint/max-lines, import/max-dependencies, eslint/max-lines-per-function -- one page: list states, logout, legacy and shared permission panels, and the detail sheet (UI-S6b) */
import { cleanup, render, screen, waitFor, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
// oxlint-disable-next-line import/no-unassigned-import -- 結果不明の印（IndexedDB。docs/ui-s6-plan.md 2.3 の 2）の作り物
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { resetOnceTable } from "../../lib/ui/client-once.ts";
import { fakeLocks } from "../../lib/ui/send-gate-test-support.ts";
import { installDialogShim } from "../../lib/ui/components/dialog-test-support.ts";
import { ApiFailure } from "../../lib/api/error.ts";
import { LogoutStopped, type LogoutResumeResult } from "../../lib/ui/client-logout.ts";
import type * as ClientPermissions from "../../lib/ui/client-permissions.ts";
import type { PendingApproval } from "../../lib/ui/client-pending.ts";
import type * as ClientReapproval from "../../lib/ui/client-reapproval.ts";
import { required } from "../../lib/ui/flow-support.ts";
import { withDecryptAll } from "../../lib/ui/kind-grants.ts";
import { OLD_BELOW, READ_STALLED_NOTICE } from "../../lib/ui/storage-stall.ts";
import { holdReadwrites } from "../../lib/storage/test-support.ts";
import { ACCOUNT_CHANNEL } from "../../lib/ui/confirm-contract.ts";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

const client = "ab".repeat(32);
const mocks = vi.hoisted(() => ({
  listClients: vi.fn<() => Promise<unknown[]>>(),
  resumeApprovals:
    vi.fn<
      (
        s: unknown,
        settled?: (
          op: { client: string; shown?: { narrowedAt?: number } },
          error?: unknown,
        ) => void,
      ) => Promise<number>
    >(),
  reapprovalOutcome:
    vi.fn<
      (s: unknown, op: unknown, failure?: unknown) => Promise<ClientReapproval.ReapprovalState>
    >(),
  savedNarrowings: vi.fn<(s: unknown) => PendingApproval[]>(),
  newerOperations: vi.fn<(s: unknown) => string[]>(() => []),
  continueApproval: vi.fn<(s: unknown, op: PendingApproval) => Promise<unknown>>(),
  copySaved: vi.fn<(s: unknown, op: PendingApproval) => boolean | undefined>(() => false),
  discardUnverifiable: vi.fn<(s: unknown, op: PendingApproval) => Promise<boolean>>(),
  resumeLogouts: vi.fn<() => Promise<LogoutResumeResult[]>>(),
  logoutClient: vi.fn<(s: unknown, row: unknown) => Promise<void>>(),
  restrictClient: vi.fn<(s: unknown, c: string, e: string, g: number) => Promise<void>>(),
  approveClient:
    vi.fn<
      (
        s: unknown,
        c: string,
        k: string,
        p: { methods: string[] },
        g: number,
        shown?: unknown,
        recorded?: (op: PendingApproval) => void,
      ) => Promise<void>
    >(),
  setSignKind: vi.fn<(s: unknown, row: unknown, kind: number, on: boolean) => Promise<void>>(),
  revokeScope: vi.fn<(s: unknown, c: string, scope: unknown) => Promise<void>>(),
  setDecryptAll: vi.fn<(s: unknown, row: unknown, on: boolean) => Promise<void>>(),
  saveGrant: vi.fn<(s: unknown, row: unknown, next: unknown) => Promise<string>>(),
  revokeRange: vi.fn<(s: unknown, row: unknown, range: unknown) => Promise<string>>(),
}));

const protocol = vi.hoisted(() => ({ value: 1 as 1 | 2, accountEpoch: 0 }));
vi.mock("../../lib/ui/app.svelte.ts", () => {
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- Vitest hoists this factory before module declarations.
  const accountForTest = () => ({
    api: {
      get protocol() {
        return protocol.value;
      },
      now: () => 1_800_000_000,
    },
    log: {},
    accountId: "aa".repeat(32),
    identity: { signer: { groupKey: "cc".repeat(32) }, user: { groupKey: "ee".repeat(32) } },
  });
  let epoch = -1;
  let account = accountForTest();
  return {
    app: {
      phase: "ready",
      get account() {
        if (epoch !== protocol.accountEpoch) {
          epoch = protocol.accountEpoch;
          account = accountForTest();
        }
        return account;
      },
    },
  };
});
// The connect sheet is closed here, so its saved results are never read.
vi.mock("../../lib/ui/signer.ts", () => ({ pageSigner: () => ({ sharedOutbound: {} }) }));
vi.mock("../../lib/ui/clients.ts", async () => {
  const actual = await vi.importActual<typeof ClientReapproval>(
    "../../lib/ui/client-reapproval.ts",
  );
  return {
    ...mocks,
    ApprovalUnconfirmed: actual.ApprovalUnconfirmed,
    CancelPending: actual.CancelPending,
  };
});
vi.mock("../../lib/ui/client-permissions.ts", async (original) => ({
  ...(await original<typeof ClientPermissions>()),
  setSignKind: mocks.setSignKind,
  revokeScope: mocks.revokeScope,
  setDecryptAll: mocks.setDecryptAll,
  saveGrant: mocks.saveGrant,
  revokeRange: mocks.revokeRange,
}));
const {
  ApprovalBasisStale,
  ApprovalStopped,
  ApprovalUnconfirmed,
  CancelPending,
  ProvisionalUnknown,
} = await vi.importActual<typeof ClientReapproval>("../../lib/ui/client-reapproval.ts");
const { NarrowedOnly } = await vi.importActual<typeof ClientPermissions>(
  "../../lib/ui/client-permissions.ts",
);

const { default: Page } = await import("./+page.svelte");

/** 接続アプリの詳細のシート（UI-S6b。操作はカードからシートへ移った。docs/ui-s6-plan.md 1.1）。 */
const sheet = () => within(screen.getByRole("dialog", { name: "接続アプリの詳細" }));

/** 操作の確かめの窓（切断・ブロック。docs/ui-s6-plan.md 2.7）で、実行する側を押す。 */
async function confirmIn(
  user: ReturnType<typeof userEvent.setup>,
  title: string,
  action: string,
): Promise<void> {
  const window = await screen.findByRole("alertdialog", { name: title });
  await user.click(within(window).getByRole("button", { name: action }));
}

const row = (blocked: boolean) => ({
  client,
  connected: !blocked,
  blocked,
  permissions: blocked
    ? { methods: [], kinds: [] }
    : { methods: ["get_public_key", "sign_event"], kinds: [{ from: 1, to: 1 }] },
  session: { generation: 3, state: blocked ? "blocked" : "known" },
  // 開始の要求の期限の基準 B（一覧の応答から。R3）。
  startBasis: 1_799_999_940,
});

let restoreDialog: () => void = () => {};
beforeEach(() => {
  vi.resetAllMocks();
  protocol.accountEpoch += 1;
  // シートと確かめの窓（jsdom の薄い差し替え）と、試験ごとに空の IndexedDB（UI-S6b）。
  restoreDialog = installDialogShim();
  globalThis.indexedDB = new IDBFactory();
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { locks: fakeLocks() }));
  resetOnceTable();
  protocol.value = 1;
  mocks.resumeApprovals.mockResolvedValue(0);
  mocks.resumeLogouts.mockResolvedValue([]);
  mocks.listClients.mockResolvedValue([row(false)]);
  mocks.newerOperations.mockReturnValue([]);
  mocks.continueApproval.mockResolvedValue(null);
  mocks.copySaved.mockReturnValue(false);
  mocks.discardUnverifiable.mockResolvedValue(false);
  saved("none");
  mocks.saveGrant.mockResolvedValue("widened");
  mocks.revokeRange.mockResolvedValue("reapproved");
});
afterEach(() => {
  cleanup();
  restoreDialog();
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("edits a connected client's permissions and re-approves with the new set", async () => {
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  await user.click(screen.getByRole("button", { name: "詳しく設定する" }));
  await user.click(screen.getByLabelText("暗号化する（NIP-44）"));
  await user.click(screen.getByRole("button", { name: "この権限にする" }));
  // 版 1 の編集は、フォームを開いたときの行（世代・権限・接続の位置）に束縛して保存する（減らなければ承認し直しだけ）。
  await waitFor(() => {
    expect(mocks.saveGrant).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ client, session: { generation: 3, state: "known" } }),
      { methods: ["get_public_key", "sign_event", "nip44_encrypt"], kinds: [{ from: 1, to: 1 }] },
    );
  });
  expect(await screen.findByText("権限を設定し直しました。")).toBeTruthy();
  // 広げる編集は 2 段の縮小ではない。
  expect(screen.queryByTestId("narrowing")).toBeNull();
  expect(mocks.approveClient).not.toHaveBeenCalled();
});

test("blocks with the server's generation, then lifts the block with chosen permissions", async () => {
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  await user.click(sheet().getByRole("button", { name: "ブロックする" }));
  await confirmIn(user, "このアプリをブロックしますか？", "ブロックする");
  await waitFor(() => {
    expect(mocks.restrictClient).toHaveBeenCalledWith(expect.anything(), client, "block", 3);
  });
  await waitForListIdle();
  mocks.listClients.mockResolvedValue([row(true)]);
  await user.click(screen.getByRole("button", { name: "一覧を更新する" }));
  expect(await sheet().findByText("ブロック中")).toBeTruthy();
  await waitForListIdle();
  await user.click(sheet().getByRole("button", { name: "ブロックを解除する" }));
  await user.click(screen.getByRole("button", { name: "解除して承認する" }));
  await waitFor(() => {
    expect(mocks.approveClient).toHaveBeenCalledTimes(1);
  });
  expect(mocks.approveClient.mock.calls[0]?.slice(1, 3)).toEqual([client, "unblock"]);
  expect(mocks.approveClient.mock.calls[0]?.[3].methods).toContain("get_public_key");
});

test("a generation conflict reloads the list and tells the user", async () => {
  mocks.logoutClient.mockRejectedValueOnce(new ApiFailure("conflict", 409));
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  await user.click(sheet().getByRole("button", { name: "切断" }));
  await confirmIn(user, "このアプリを切断しますか？", "切断する");
  await waitFor(() => {
    expect(mocks.listClients).toHaveBeenCalledTimes(2);
  });
  expect(screen.getByRole("alert").textContent).toContain("別の操作と重なりました");
});

test("shows progress and lets the user retry a logout before showing completion", async () => {
  const action = Promise.withResolvers<void>();
  mocks.logoutClient.mockReturnValueOnce(action.promise).mockResolvedValueOnce();
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  await user.click(sheet().getByRole("button", { name: "切断" }));
  await confirmIn(user, "このアプリを切断しますか？", "切断する");
  expect(sheet().getByText("ログアウト中")).toBeTruthy();
  expect(screen.queryByText("ログアウト済み")).toBeNull();
  expect(screen.queryByText("ログアウトしました。")).toBeNull();
  await waitFor(() => {
    expect(mocks.logoutClient).toHaveBeenCalledTimes(1);
  });

  mocks.listClients.mockResolvedValue([{ ...row(false), connected: false, logoutPending: true }]);
  action.reject(new ApiFailure("network"));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "ログアウトを完了できませんでした",
  );
  const retry = await sheet().findByRole("button", { name: "切断を再試行する" });
  expect(screen.queryByText("ログアウト済み")).toBeNull();
  mocks.listClients.mockResolvedValue([
    { ...row(false), connected: false, session: { generation: 4, state: "logged_out" } },
  ]);
  await user.click(retry);
  expect(await sheet().findByText("ログアウト済み")).toBeTruthy();
  expect(sheet().getByText("ログアウトしました。")).toBeTruthy();
});

test("a server-known row with no log permission is shown as needing re-approval and can still be logged out", async () => {
  mocks.listClients.mockResolvedValue([{ ...row(false), connected: false }]);
  mocks.logoutClient.mockResolvedValueOnce();
  render(Page);
  expect(await screen.findByText("再承認が必要")).toBeTruthy();
  expect(screen.getByText(/署名はしません/u)).toBeTruthy();
  expect(screen.queryByText("ログアウト済み")).toBeNull();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "詳細" }));
  await user.click(sheet().getByRole("button", { name: "切断" }));
  await confirmIn(user, "このアプリを切断しますか？", "切断する");
  await waitFor(() => {
    expect(mocks.logoutClient).toHaveBeenCalledTimes(1);
  });
  // 三つ目は、保存した切断が無く新しい ID を作る分岐の門（UI-S6b、docs/ui-s6-plan.md 5.2.1 の 1・4）。
  expect(mocks.logoutClient).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ client, connected: false }),
    expect.any(Function),
  );
});

const refreshButton = () =>
  screen.getByRole<HTMLButtonElement>("button", { name: "一覧を更新する" });

const waitForListIdle = () =>
  waitFor(() => {
    expect(refreshButton().disabled).toBe(false);
  });

test("resumes pending logouts on mount, foreground return, and a sync notification", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  render(Page);
  await screen.findByText("接続中");
  await waitFor(() => {
    expect(refreshButton().disabled).toBe(false);
  });
  expect(mocks.resumeLogouts).toHaveBeenCalledTimes(1);

  visibility.mockReturnValue("visible");
  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => {
    expect(mocks.resumeLogouts).toHaveBeenCalledTimes(2);
  });
  await waitFor(() => {
    expect(refreshButton().disabled).toBe(false);
  });

  const channel = new BroadcastChannel(ACCOUNT_CHANNEL);
  try {
    mocks.resumeLogouts.mockResolvedValueOnce([{ client, status: "completed" }]);
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is same-origin
    channel.postMessage({ type: "sync" });
    expect(await screen.findByText("中断していたログアウトを完了しました。")).toBeTruthy();
    expect(mocks.resumeLogouts).toHaveBeenCalledTimes(3);
  } finally {
    channel.close();
  }
});

function clientCard(key: string) {
  const card = screen.getByText(key).closest("li");
  if (card === null) throw new Error("missing client row");
  return within(card);
}

/** 一覧の上の、そのアプリの文（短い鍵の前置き。カードの中には通知を置かない。docs/ui-s6-plan.md 1.4）。 */
function listAlert(key: string): HTMLElement {
  const found = screen
    .getAllByRole("alert")
    .find((alert) => alert.textContent.startsWith(`${key.slice(0, 8)}…${key.slice(-6)} `));
  if (found === undefined) throw new Error("missing list alert");
  return found;
}

test("shows all definitive failures by row even after a transient failure and a foreground refresh", async () => {
  const other = "de".repeat(32);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  mocks.resumeLogouts.mockResolvedValueOnce([
    { client: "ef".repeat(32), status: "failed", cause: new ApiFailure("network") },
    {
      client,
      status: "failed",
      cause: new LogoutStopped(client, new ApiFailure("forbidden", 403)),
    },
    {
      client: other,
      status: "failed",
      cause: new LogoutStopped(other, new ApiFailure("bad_request", 400)),
    },
  ]);
  const disconnected = { ...row(false), connected: false, logoutPending: false };
  mocks.listClients.mockResolvedValue([disconnected, { ...disconnected, client: other }]);
  render(Page);
  await screen.findAllByRole("button", { name: "詳細" });
  await waitFor(() => {
    expect(refreshButton().disabled).toBe(false);
  });
  // 止まった切断の文は、行の有無に依らず一覧の上に（短い鍵つき。カードには置かない）。
  expect(clientCard(client).queryByRole("alert")).toBeNull();
  expect(listAlert(client).textContent).toContain("この操作は許されていません");
  expect(listAlert(other).textContent).toContain("要求を受け付けませんでした");
  expect(listAlert(other).textContent).toContain("接続アプリ側");

  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => {
    expect(mocks.listClients).toHaveBeenCalledTimes(2);
  });
  expect(listAlert(client).textContent).toContain("この操作は許されていません");
  expect(listAlert(other).textContent).toContain("要求を受け付けませんでした");
  expect(screen.queryByText("ログアウト中")).toBeNull();
  mocks.logoutClient.mockResolvedValueOnce();
  const user = userEvent.setup();
  await user.click(clientCard(client).getByRole("button", { name: "詳細" }));
  // シートを開いている間、そのアプリの文はシートの中にだけ。
  expect(sheet().getByRole("alert").textContent).toContain("この操作は許されていません");
  expect(() => listAlert(client)).toThrow("missing list alert");
  await user.click(sheet().getByRole("button", { name: "切断を再試行する" }));
  await waitFor(() => {
    expect(mocks.logoutClient).toHaveBeenCalledTimes(1);
  });
  await waitFor(() => {
    expect(sheet().queryByRole("alert")).toBeNull();
  });
  expect(listAlert(other).textContent).toContain("要求を受け付けませんでした");
});

test("unreadable saved data is said on the page, and revoking everything is still sent", async () => {
  mocks.savedNarrowings.mockImplementation(() => {
    throw new Error("storage unreadable");
  });
  render(Page);
  const user = userEvent.setup();
  expect(
    await screen.findByText(
      "この端末の保存を読めないため、中断していた承認を確かめられません。取り消しの途中の操作だけを続けます。",
    ),
  ).toBeTruthy();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  await user.click(sheet().getByRole("button", { name: "すべての許可を取り消す" }));
  await waitFor(() => {
    expect(mocks.restrictClient).toHaveBeenCalledWith(expect.anything(), client, "revoke", 3);
  });
});

test("a failed list refresh keeps the rows, so the user can still block an app", async () => {
  render(Page);
  const user = userEvent.setup();
  await screen.findByRole("button", { name: "権限" });
  await waitForListIdle();
  mocks.listClients.mockRejectedValue(new ApiFailure("unavailable"));
  await user.click(refreshButton());
  expect(await screen.findByRole("alert")).toBeTruthy();
  await waitForListIdle();
  await user.click(screen.getByRole("button", { name: "権限" }));
  await user.click(sheet().getByRole("button", { name: "ブロックする" }));
  await confirmIn(user, "このアプリをブロックしますか？", "ブロックする");
  await waitFor(() => {
    expect(mocks.restrictClient).toHaveBeenCalledWith(expect.anything(), client, "block", 3);
  });
});

test("t568: a list that could not be read does not say that there are no apps", async () => {
  mocks.listClients.mockRejectedValue(new ApiFailure("network"));
  render(Page);
  expect((await screen.findByRole("alert")).textContent).toContain("サーバーに接続できません。");
  expect(await screen.findByText("アプリの一覧を読めませんでした。")).toBeTruthy();
  expect(screen.queryByText(/まだアプリはありません/u)).toBeNull();
  await waitForListIdle();
  mocks.listClients.mockResolvedValue([]);
  await userEvent.click(refreshButton());
  expect(await screen.findByText(/まだアプリはありません/u)).toBeTruthy();
});

test("t542: a list that waits for a storage without an answer says so, and that the rows are old", async () => {
  render(Page);
  await screen.findByRole("button", { name: "権限" });
  await waitForListIdle();
  mocks.listClients.mockReturnValue(new Promise(() => {}));
  const stall = holdReadwrites("rime");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    screen.getByRole("button", { name: "一覧を更新する" }).click();
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(500);
      expect(screen.getByRole("alert").textContent).toBe(READ_STALLED_NOTICE + OLD_BELOW);
    });
  } finally {
    vi.useRealTimers();
    stall.restore();
  }
});

test("t542: an empty list has nothing below that could be old", async () => {
  mocks.listClients.mockResolvedValue([]);
  render(Page);
  await screen.findByText(/まだアプリはありません/u);
  await waitForListIdle();
  mocks.listClients.mockReturnValue(new Promise(() => {}));
  const stall = holdReadwrites("rime");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    screen.getByRole("button", { name: "一覧を更新する" }).click();
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(500);
      expect(screen.getByRole("alert").textContent).toBe(READ_STALLED_NOTICE);
    });
  } finally {
    vi.useRealTimers();
    stall.restore();
  }
});

test("an unblock form stays bound to the generation it showed and closes on a conflict", async () => {
  mocks.listClients.mockResolvedValue([row(true)]);
  mocks.approveClient.mockRejectedValueOnce(new ApiFailure("conflict", 409));
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "ブロックを解除する" }));
  // フォームを開いたあとで、別の端末が状態を進めた（一覧の取り直しで世代と B が変わる）。
  mocks.listClients.mockResolvedValue([
    { ...row(true), session: { generation: 9, state: "blocked" }, startBasis: 1_800_000_500 },
  ]);
  await user.click(screen.getByRole("button", { name: "解除して承認する" }));
  await waitFor(() => {
    // 世代も期限の基準も、フォームを開いたときの一覧のまま（R3）。
    expect(mocks.approveClient.mock.calls[0]?.[4]).toEqual({
      generation: 3,
      basis: 1_799_999_940,
    });
  });
  expect(await screen.findByText(/別の操作と重なりました/u)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "解除して承認する" })).toBeNull();
  expect(sheet().getByRole("button", { name: "ブロックを解除する" })).toBeTruthy();
});

test("a failing resume of a saved approval is shown, not swallowed", async () => {
  mocks.resumeApprovals.mockRejectedValueOnce(new ApiFailure("conflict", 409));
  render(Page);
  expect(await screen.findByText(/中断していた承認を完了できませんでした/u)).toBeTruthy();
  expect(await screen.findByText("接続中")).toBeTruthy();
});

const peer = "12".repeat(32);
const self = "ee".repeat(32);
const sharedRow = {
  ...row(false),
  permissions: {
    methods: ["sign_event"],
    kinds: [
      { from: 1, to: 1 },
      { from: 7, to: 7 },
    ],
  },
  permissionsV2: {
    signKinds: [1, 7, 9802],
    legacyKindRanges: [{ from: 20, to: 22 }],
    crypto: [
      { method: "nip44_encrypt" as const, peer },
      { method: "nip44_decrypt" as const, peer: self },
    ],
  },
  lastUsed: { at: 1_800_000_000 - 60, method: "sign_event", eventKind: 7 },
};

test("shared (API 2): lists what is always confirmed and always denied, and explains what stays manual (G1)", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([sharedRow]);
  const { alwaysConfirm } = await import("../../lib/signer/sign-rules.ts");
  render(Page);
  const open = await screen.findByRole("button", { name: "権限" });
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("接続アプリ");
  const confirm = screen.getByRole("list", { name: "いつも毎回確認する種類の一覧" });
  expect(within(confirm).getAllByRole("listitem")).toHaveLength(alwaysConfirm.size);
  expect(within(confirm).getByText("プロフィール · kind 0")).toBeTruthy();
  expect(within(confirm).getByText("フォロー · kind 3")).toBeTruthy();
  expect(within(confirm).getAllByText("毎回確認")).toHaveLength(alwaysConfirm.size);
  expect(screen.queryByTestId("legacy-note")).toBeNull();
  const denied = screen.getByRole("list", { name: "常に拒否する種類の一覧" });
  expect(within(denied).getByText(/kind 24133/u)).toBeTruthy();
  // 一覧の行: この端末で確認できた最後の利用（範囲を明記）と、確認なしで署名する種類。
  expect(screen.getByText("この端末で確認できた最後の利用")).toBeTruthy();
  expect(screen.getByTestId("last-used").textContent).toMatch(/（署名 · リアクション）$/u);
  // 「権限」は、接続アプリの詳細のシートを開く（UI-S6b。権限の欄はシートの中で畳まない）。
  expect(open.getAttribute("aria-haspopup")).toBe("dialog");
  await userEvent.setup().click(open);
  expect(sheet().getByRole("region", { name: "このアプリの権限" })).toBeTruthy();
  // 範囲のテキストの入力やメソッドのスイッチは出さない（5.1: 数字入力・範囲編集の UI は設けない）。
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByLabelText("暗号化する（NIP-44）")).toBeNull();
  const note = screen.getByTestId("shared-note").textContent;
  // G1: 範囲の中でも、限定の kind は自動で署名しない。
  expect(note).toContain("kind 22242・27235・9734・30078");
  expect(note).toContain("自動では署名せず、確認します");
  expect(note).toContain("Blossom（kind 24242）");
  // 以前の注意（暗号の許可が消える）は、事実でなくなったので出さない。
  expect(document.body.textContent).not.toContain("相手ごとの暗号の許可は消え");
  expect(
    screen.getByText(/DM の読み取りと相手ごとの暗号の許可、旧版の範囲はそのまま残ります/u),
  ).toBeTruthy();
  expect(screen.getByTestId("legacy-ranges").textContent).toContain("kind 20-22");
});

const state = (name: RegExp) => screen.getByRole<HTMLInputElement>("switch", { name }).checked;
const key = (n: number) => n.toString(16).padStart(2, "0").repeat(32);

test("shared (API 2): one switch per kind reflects the grant and saves only that kind", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([sharedRow]);
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  const switches = screen.getAllByRole<HTMLInputElement>("switch", { name: /kind \d/u });
  // テンプレート（広め）の 10 種類と、すでに許可している通常の種類（9802）。
  expect(switches).toHaveLength(11);
  expect(state(/kind 1 /u)).toBe(true);
  expect(state(/kind 7 /u)).toBe(true);
  expect(state(/kind 6 /u)).toBe(false);
  // 旧版の範囲（20-22）に入る種類も ON に見える（判断と同じ条件）。
  expect(state(/kind 21 /u)).toBe(true);
  expect(state(/kind 9802/u)).toBe(true);
  await user.click(screen.getByRole("switch", { name: /kind 6 /u }));
  await waitFor(() => {
    expect(mocks.setSignKind).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ client, permissionsV2: sharedRow.permissionsV2 }),
      6,
      true,
    );
  });
  expect(await screen.findByText("「リポスト」を確認なしで署名するようにしました。")).toBeTruthy();
  // 保存のあとも欄は開いたまま。表示は取り直した一覧（判断に使う最新の権限）に従う。
  expect(screen.getByRole<HTMLInputElement>("switch", { name: /kind 6 /u }).checked).toBe(false);
  await waitForListIdle();
  await user.click(screen.getByRole("switch", { name: /kind 7 /u }));
  await waitFor(() => {
    expect(mocks.setSignKind).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      7,
      false,
    );
  });
});

test("shared (API 2): each 今後自動 crypto grant is listed with its warning and revoked one by one", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([sharedRow]);
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  const grants = screen.getByRole("list", { name: "個別の許可の一覧" });
  const items = within(grants).getAllByRole("listitem");
  expect(items).toHaveLength(2);
  expect(items[0]?.textContent).toContain("暗号化（NIP-44）・相手 12121212…121212");
  expect(items[0]?.textContent).toContain("この相手との内容が、このアプリに渡り得ます");
  expect(items[1]?.textContent).toContain("復号（NIP-44）・自分宛て");
  expect(items[1]?.textContent).toContain("ほかの自分宛てのデータも");
  // ボタンの名前は、どの許可を取り消すかまで言う（同じ「取り消す」が並ぶため）。
  await user.click(
    within(grants).getByRole("button", {
      name: "「暗号化（NIP-44）・相手 12121212…121212」を取り消す",
    }),
  );
  await waitFor(() => {
    expect(mocks.revokeScope).toHaveBeenCalledWith(expect.anything(), client, {
      method: "nip44_encrypt",
      peer,
    });
  });
  expect(mocks.approveClient).not.toHaveBeenCalled();
});

const manyDms = "一度に多くの DM を読むアプリでは、読めないものが出ることがあります";
const reads = () => screen.getByRole<HTMLInputElement>("switch", { name: /DM をすべて読む/u });

test("t508: DM reading is off, is given only after the warning, and is taken back with one tap", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([sharedRow]);
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  expect(reads().checked).toBe(false);
  expect(screen.queryByText(manyDms)).toBeNull();
  await user.click(reads());
  const warning = "DM の読み取りを許可しますか？";
  expect(screen.getByText(/これまでの古い DM も/u)).toBeTruthy();
  // 相手を決めた復号の許可があるので、まとめることと、切った後のことを、付ける前に言う。
  expect(
    screen.getByText(/この許可にまとめます。この許可を取り消した後は、どの相手の分も、もう一度/u),
  ).toBeTruthy();
  await confirmIn(user, warning, "やめる");
  expect(mocks.setDecryptAll).not.toHaveBeenCalled();
  expect(reads().checked).toBe(false);

  await user.click(reads());
  mocks.listClients.mockResolvedValue([
    { ...sharedRow, permissionsV2: withDecryptAll(sharedRow.permissionsV2) },
  ]);
  await confirmIn(user, warning, "読み取りを許可する");
  await waitFor(() => {
    expect(mocks.setDecryptAll).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ client, permissionsV2: sharedRow.permissionsV2 }),
      true,
    );
  });
  await waitForListIdle();
  expect(reads().checked).toBe(true);
  // 許可しても読めないものがあり得ることは、スイッチが ON の間だけ言う（t561）。
  expect(screen.getByText(manyDms)).toBeTruthy();
  await user.click(reads());
  await waitFor(() => {
    expect(mocks.setDecryptAll).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      false,
    );
  });
  const done = await screen.findByText(/DM の読み取り.*取り消しました/u);
  expect(done.textContent).not.toContain("残っています");
});

test("t508: without a decrypt grant for one peer, the warning says nothing about merging", async () => {
  protocol.value = 2;
  const permissionsV2 = { signKinds: [1], crypto: [{ method: "nip44_encrypt" as const, peer }] };
  mocks.listClients.mockResolvedValue([{ ...sharedRow, permissionsV2 }]);
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  await user.click(reads());
  expect(screen.getByText(/これまでの古い DM も/u)).toBeTruthy();
  expect(screen.queryByText(/まとめます/u)).toBeNull();
});

// 二つの端末の操作が重なると、両方が残り得る。片方だけを取り消しても、もう片方で読める。
test("t508: with DM reading and a decrypt grant for one peer, revoking either says that the other still reads", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([
    { ...sharedRow, permissionsV2: { ...sharedRow.permissionsV2, decryptAll: true } },
  ]);
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  const grants = screen.getByRole("list", { name: "個別の許可の一覧" });
  await user.click(within(grants).getByRole("button", { name: /^「復号/u }));
  expect(await screen.findByText(/この相手の分も、まだ確認なしで読めます/u)).toBeTruthy();
  await waitForListIdle();
  await user.click(within(grants).getByRole("button", { name: /^「暗号化/u }));
  expect(await screen.findByText(/次に頼まれたときに、また確認します/u)).toBeTruthy();
  await waitForListIdle();
  await user.click(reads());
  expect(await screen.findByText(/相手を決めて許可した復号は残っています/u)).toBeTruthy();
});

test("shared (API 2): a conflicting concurrent change closes the panel and asks to re-check", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([sharedRow]);
  mocks.setSignKind.mockRejectedValueOnce(new ApiFailure("conflict", 409));
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  await user.click(screen.getByRole("switch", { name: /kind 6 /u }));
  expect((await screen.findByRole("alert")).textContent).toContain("別の操作と重なりました");
  await waitFor(() => {
    expect(mocks.listClients).toHaveBeenCalledTimes(2);
  });
});

test("shared (API 2): unblocking chooses a template card and grants its expansion", async () => {
  protocol.value = 2;
  const { expandTemplate } = await import("../../lib/signer/templates.ts");
  mocks.listClients.mockResolvedValue([row(true)]);
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "ブロックを解除する" }));
  expect(screen.queryByRole("switch")).toBeNull();
  await user.click(screen.getByRole("radio", { name: /^基本/u }));
  await user.click(screen.getByRole("button", { name: "解除して承認する" }));
  await waitFor(() => {
    // 単段の操作は、仮記録を書いた手元の操作を受け取る（保存を書けなくても、このページで続けられる。PR-3）。
    expect(mocks.approveClient).toHaveBeenCalledWith(
      expect.anything(),
      client,
      "unblock",
      expandTemplate("basic", null),
      { generation: 3, basis: 1_799_999_940 },
      undefined,
      expect.any(Function),
    );
  });
});

test("legacy (API 1, the default): no always-confirm promise, the legacy rule is explained, kinds are listed read-only", async () => {
  const { decide } = await import("../../lib/policy/index.ts");
  // 従来の判断では、範囲に入れた kind 3 は確認なしで許可される。画面の説明はこれに合わせる。
  const connected = {
    connected: true,
    blocked: false,
    permissions: { methods: ["sign_event" as const], kinds: [{ from: 3, to: 3 }] },
  };
  const event = { kind: 3, created_at: 1, tags: [], content: "", pubkey: "" };
  expect(decide(connected, { id: "r", method: "sign_event", event }).kind).toBe("allow");
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  expect(screen.queryByRole("list", { name: "いつも毎回確認する種類の一覧" })).toBeNull();
  expect(screen.queryByText(/「今後自動」にはできません/u)).toBeNull();
  expect(screen.getByTestId("legacy-note").textContent).toContain("従来の方式（版 1）");
  expect(
    within(screen.getByRole("list", { name: "常に拒否する種類の一覧" })).getByText(/kind 24133/u),
  ).toBeTruthy();
  expect(screen.queryByTestId("shared-note")).toBeNull();
  expect(screen.queryByText(/最後の利用/u)).toBeNull();
  // 版 1 はスイッチを出さない（2 段の縮小はこの PR では扱わない）。変えるのは「詳しく設定する」。
  expect(screen.queryByRole("switch")).toBeNull();
  const listed = screen.getByRole("list", { name: "確認なしで署名する種類の一覧" });
  expect(within(listed).getByText(/kind 1$/u)).toBeTruthy();
  expect(within(listed).queryByText(/kind 6$/u)).toBeNull();
  expect(screen.getByRole("button", { name: "詳しく設定する" })).toBeTruthy();
  expect(mocks.setSignKind).not.toHaveBeenCalled();
});

test("each state is named in words, and ended connections are kept apart", async () => {
  mocks.listClients.mockResolvedValue([
    { ...row(false), client: key(1) },
    { ...row(true), client: key(2) },
    {
      ...row(false),
      client: key(3),
      connected: false,
      session: { generation: 2, state: "logged_out" },
    },
    { ...row(false), client: key(4), session: undefined },
    { ...row(false), client: key(5), connected: false },
    { ...row(false), client: key(6), logoutPending: true },
  ]);
  render(Page);
  await screen.findByText("接続中");
  const label = (n: number) => clientCard(key(n)).getByTestId("status").textContent?.trim();
  expect(label(1)).toBe("接続中");
  expect(label(2)).toBe("ブロック中");
  expect(label(3)).toBe("ログアウト済み");
  expect(label(4)).toBe("つなぎ直しが必要");
  expect(label(5)).toBe("再承認が必要");
  expect(label(6)).toBe("ログアウト中");
  expect(clientCard(key(2)).getByText(/新しい依頼も届きません/u)).toBeTruthy();
  expect(clientCard(key(3)).getByText(/アプリ側でつなぎ直してください/u)).toBeTruthy();
  expect(
    clientCard(key(4)).getByText(
      /依頼が届かなくなることがあります。.*アプリ側でつなぎ直してください/u,
    ),
  ).toBeTruthy();
  // ログアウト済みは「終了した接続」に分け、署名の操作を出さない。
  const endedList = screen.getByRole("list", { name: "終了した接続の一覧" });
  expect(within(endedList).getAllByRole("listitem")).toHaveLength(1);
  expect(clientCard(key(3)).queryByRole("button", { name: "権限" })).toBeNull();
  expect(clientCard(key(3)).queryByRole("button", { name: "切断" })).toBeNull();
  expect(clientCard(key(2)).queryByRole("button", { name: "切断" })).toBeNull();
  // 操作はシートの中（開くボタンは「権限」「ブロックを解除する」「詳細」のどれか一つ）。
  expect(clientCard(key(1)).getByRole("button", { name: "権限" })).toBeTruthy();
  expect(clientCard(key(2)).getByRole("button", { name: "ブロックを解除する" })).toBeTruthy();
  expect(clientCard(key(3)).getByRole("button", { name: "詳細" })).toBeTruthy();
  expect(clientCard(key(6)).queryByRole("button", { name: "切断を再試行する" })).toBeNull();
  await userEvent.setup().click(clientCard(key(6)).getByRole("button", { name: "詳細" }));
  expect(sheet().getByRole("button", { name: "切断を再試行する" })).toBeTruthy();
});

// ───── 切断の確認は、開いた時点の接続に固定する（5.6、R3） ─────

test("the disconnect confirmation logs out the connection that was shown when it opened", async () => {
  mocks.listClients.mockResolvedValue([{ ...row(false), connectionSeq: 7 }]);
  mocks.logoutClient.mockResolvedValueOnce();
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  await user.click(sheet().getByRole("button", { name: "切断" }));
  expect(
    (await screen.findByRole("alertdialog", { name: "このアプリを切断しますか？" })).textContent,
  ).toMatch(/このアプリからの署名の依頼を止め/u);
  // 同じ接続のまま一覧を取り直しても、確認は開いたまま。
  await user.click(screen.getByRole("button", { name: "一覧を更新する" }));
  await waitFor(() => {
    expect(mocks.listClients).toHaveBeenCalledTimes(2);
  });
  await waitForListIdle();
  await confirmIn(user, "このアプリを切断しますか？", "切断する");
  await waitFor(() => {
    expect(mocks.logoutClient).toHaveBeenCalledTimes(1);
  });
  expect(mocks.logoutClient.mock.calls[0]?.[1]).toMatchObject({
    client,
    connectionSeq: 7,
    session: { generation: 3, state: "known" },
  });
});

test("a refresh that shows a different connection closes the disconnect confirmation", async () => {
  mocks.listClients.mockResolvedValue([{ ...row(false), connectionSeq: 7 }]);
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  await user.click(sheet().getByRole("button", { name: "切断" }));
  expect(
    await screen.findByRole("alertdialog", { name: "このアプリを切断しますか？" }),
  ).toBeTruthy();
  // 別の端末が切断して、同じアプリがつなぎ直した（新しい世代と接続の位置）。
  mocks.listClients.mockResolvedValue([
    { ...row(false), connectionSeq: 12, session: { generation: 5, state: "known" } },
  ]);
  await user.click(screen.getByRole("button", { name: "一覧を更新する" }));
  // 窓は制御が閉じ、切断の文を一か所（シートの上の一行）にだけ出す。標準の「状態が変わりました」は出さない（2.7 の 2）。
  expect(await sheet().findByText(/切断の確認を閉じました/u)).toBeTruthy();
  expect(screen.getAllByText(/切断の確認を閉じました/u)).toHaveLength(1);
  expect(screen.queryByText(/状態が変わりました/u)).toBeNull();
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(mocks.logoutClient).not.toHaveBeenCalled();
  // 新しい接続を切るには、あらためて確認を開く。
  await user.click(sheet().getByRole("button", { name: "切断" }));
  mocks.logoutClient.mockResolvedValueOnce();
  await confirmIn(user, "このアプリを切断しますか？", "切断する");
  await waitFor(() => {
    expect(mocks.logoutClient.mock.calls[0]?.[1]).toMatchObject({
      connectionSeq: 12,
      session: { generation: 5 },
    });
  });
});

// ───── 旧版から持ち越した範囲の種類も、一覧に出して取り消せる（R4） ─────

test("shared (API 2): kinds carried in a small legacy range get their own switch and are revoked one by one", async () => {
  protocol.value = 2;
  const carried = {
    ...row(false),
    permissionsV2: { signKinds: [], legacyKindRanges: [{ from: 15, to: 25 }], crypto: [] },
  };
  mocks.listClients.mockResolvedValue([carried]);
  render(Page);
  const user = userEvent.setup();
  // 一覧の要約にも出る（実際に確認なしで署名される種類）。
  expect(await screen.findByText(/未登録の種類 \(kind 19\)/u)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "権限" }));
  const kind19 = screen.getByRole<HTMLInputElement>("switch", { name: /kind 19\)/u });
  expect(kind19.checked).toBe(true);
  // 範囲の中でも、版 2 で自動にならない種類（毎回確認など）は出さない。
  expect(screen.getByRole<HTMLInputElement>("switch", { name: /kind 20 /u }).checked).toBe(true);
  expect(screen.queryByRole("switch", { name: /kind 24242/u })).toBeNull();
  await user.click(kind19);
  await waitFor(() => {
    expect(mocks.setSignKind).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ client }),
      19,
      false,
    );
  });
});

test("legacy (API 1): a kind the range allows (kind 3) is listed (read-only)", async () => {
  mocks.listClients.mockResolvedValue([
    { ...row(false), permissions: { methods: ["sign_event"], kinds: [{ from: 1, to: 5 }] } },
  ]);
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  const listed = screen.getByRole("list", { name: "確認なしで署名する種類の一覧" });
  expect(within(listed).getByText("フォロー · kind 3")).toBeTruthy();
  expect(screen.queryByRole("switch")).toBeNull();
});

test("shared (API 2): a large legacy range is summarised and revoked as a whole (two-step narrowing)", async () => {
  protocol.value = 2;
  const wide = {
    ...row(false),
    permissionsV2: { signKinds: [], legacyKindRanges: [{ from: 0, to: 65_535 }], crypto: [] },
  };
  mocks.listClients.mockResolvedValue([wide]);
  render(Page);
  const user = userEvent.setup();
  expect(await screen.findByText(/旧版の範囲 kind 0-65535/u)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "権限" }));
  const summary = screen.getByRole("list", { name: "旧版の大きな範囲" });
  expect(within(summary).getByText(/ほかに \d+ 種類、確認なしで署名します/u)).toBeTruthy();
  // 名前のある通常の種類だけを展開し、6 万の種類を一つずつ並べない。
  expect(screen.getAllByRole("switch").length).toBeLessThan(40);
  // 範囲をまとめて取り消す（2 段の縮小）。残す許可が無ければ、取り消しだけ（自分の記録の結果）。
  mocks.revokeRange.mockResolvedValueOnce("revoked");
  await user.click(within(summary).getByRole("button", { name: "範囲をまとめて取り消す" }));
  await waitFor(() => {
    expect(mocks.revokeRange).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ client }),
      expect.objectContaining({ from: 0, to: 65_535 }),
    );
  });
  expect((await screen.findByTestId("narrowing")).dataset["phase"]).toBe("revoked");
  expect(await screen.findByText("旧版の範囲 kind 0-65535 を取り消しました。")).toBeTruthy();
});

test("R4b: the same large range saved twice opens without a duplicate-key error and is summarised once", async () => {
  protocol.value = 2;
  const twice = {
    ...row(false),
    permissionsV2: {
      signKinds: [],
      legacyKindRanges: [
        { from: 0, to: 65_535 },
        { from: 0, to: 65_535 },
      ],
      crypto: [],
    },
  };
  mocks.listClients.mockResolvedValue([twice]);
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  expect(screen.getAllByRole("list", { name: "旧版の大きな範囲" })).toHaveLength(1);
});

// ───── I3b-2t N2・M1・M2・M3: 2 段の縮小の様子は、自分の操作と再開の結果と保存から決め、検証できたことだけを言う ─────

const wideRow = {
  ...row(false),
  permissionsV2: {
    signKinds: [1],
    legacyKindRanges: [{ from: 40_000, to: 50_000 }],
    crypto: [{ method: "nip44_encrypt", peer }],
  },
};
// 2 段の縮小の 1 段目のあと（許可は空）の行。古い一覧として画面に残り得る。
const emptiedRow = { ...row(false), permissionsV2: { signKinds: [], crypto: [] } };
const narrowedAt = 42;
// 手元の操作（operationId・provisionalSeq・表示の時点）。保存と、再開の報告と、NarrowedOnly が同じものを持つ。
const mine: PendingApproval = {
  v: 1,
  operationId: "op",
  accountId: "aa".repeat(32),
  client,
  expectedGeneration: 3,
  kind: "reauthorize",
  permissions: { signKinds: [1], crypto: [] },
  shown: { permissions: { signKinds: [], crypto: [] }, connectionSeq: 0, narrowedAt },
  provisionalSeq: 43,
  provisionalFrom: "append",
  stage: "confirm",
};

const phase = (): string | undefined => screen.queryByTestId("narrowing")?.dataset["phase"];
const narrowingText = (): string => screen.getByTestId("narrowing").textContent;
/** 許可の今の効力を言い切る文言（通知では言わない。一覧の値で示す、L73）。 */
const EFFECT_CLAIM = /止まって|止まります|有効|確認なしで署名/u;
/** 一覧の「確認なしで署名」の値（許可の今の効力）。 */
async function currentEffect(): Promise<string> {
  return (await screen.findByText("確認なしで署名")).nextElementSibling?.textContent ?? "";
}

/** 保存した承認し直し（この端末の localStorage）の有無と、手元の操作の照合の結果（`reapprovalOutcome`）。 */
function saved(status: "provisional" | "unconfirmed" | "none"): void {
  mocks.reapprovalOutcome.mockResolvedValue(
    status === "provisional" ? "paused" : status === "unconfirmed" ? "unconfirmed" : "unknown",
  );
  mocks.savedNarrowings.mockReturnValue(status === "none" ? [] : [mine]);
}

async function revokeWide(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(await screen.findByRole("button", { name: "権限" }));
  await user.click(screen.getByRole("button", { name: "範囲をまとめて取り消す" }));
}

test("N2: the narrowing progress is shown while it runs and cleared when the first step fails", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([wideRow]);
  const action = Promise.withResolvers<string>();
  mocks.revokeRange.mockReturnValueOnce(action.promise);
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  await waitFor(() => {
    expect(phase()).toBe("narrowing");
  });
  expect(narrowingText()).toContain("残す許可の承認し直しを進めています");
  expect(narrowingText()).not.toMatch(EFFECT_CLAIM);
  action.reject(new ApiFailure("conflict", 409));
  expect(await screen.findByText(/別の操作と重なりました/u)).toBeTruthy();
  await waitFor(() => {
    expect(phase()).toBeUndefined();
  });
});

test("N2: a re-approval resumed in place is shown as done even when the list fetch right after it fails", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValueOnce([wideRow]).mockResolvedValue([emptiedRow]);
  mocks.revokeRange.mockRejectedValueOnce(
    new NarrowedOnly(new ApiFailure("unavailable"), client, narrowedAt, "paused", mine),
  );
  // 操作のあとの自動の再開でも終わらない（仮の記録だけと確かめた保存のまま）。
  saved("provisional");
  mocks.resumeApprovals.mockResolvedValueOnce(0).mockImplementationOnce((_, settled) => {
    const failure = new ApiFailure("unavailable");
    settled?.(mine, failure);
    return Promise.reject(failure);
  });
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  await waitFor(() => {
    expect(phase()).toBe("paused");
  });
  // 仮の記録だけと確かめても、通知は「この操作の結果」だけを言う（許可の今の効力は一覧で示す、L73）。
  expect(narrowingText()).toContain("残す許可の承認し直しは、まだ確定していません");
  expect(narrowingText()).not.toMatch(EFFECT_CLAIM);

  // 「承認し直しを続ける」: 再開は確定まで確かめた。その直後の一覧の取得だけが失敗する。
  await waitForListIdle();
  mocks.resumeApprovals.mockImplementationOnce((_, settled) => {
    settled?.(mine);
    return Promise.resolve(1);
  });
  saved("none");
  mocks.listClients.mockRejectedValue(new ApiFailure("unavailable"));
  await user.click(screen.getByRole("button", { name: "承認し直しを続ける" }));
  await waitFor(() => {
    expect(phase()).toBe("reapproved");
  });
  expect(narrowingText()).toContain("残す許可を承認し直しました");
  expect(narrowingText()).not.toMatch(/すべて取り消/u);
  // 一覧は確かめられない（古いかもしれない）と、別に伝える。
  expect(await screen.findByTestId("list-unconfirmed")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "承認し直しを続ける" })).toBeNull();
});

test("M1: when the confirmation's reply and its check are both lost, the screen does not claim the kept grants are paused", async () => {
  protocol.value = 2;
  mocks.listClients
    .mockResolvedValueOnce([wideRow])
    .mockRejectedValue(new ApiFailure("unavailable"));
  // 確定を書いたが結果を照合できず、保存は残る（仮の記録だけとは確かめられない）。
  mocks.revokeRange.mockRejectedValueOnce(
    new NarrowedOnly(new ApiFailure("unavailable"), client, narrowedAt, "unconfirmed", mine),
  );
  saved("unconfirmed");
  mocks.resumeApprovals.mockResolvedValueOnce(0).mockImplementation((_, settled) => {
    const failure = new ApiFailure("unavailable");
    settled?.(mine, failure);
    return Promise.reject(failure);
  });
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  await waitFor(() => {
    expect(phase()).toBe("unconfirmed");
  });
  expect(narrowingText()).toContain("残す許可の承認し直しは、まだ確定していません");
  expect(narrowingText()).not.toMatch(EFFECT_CLAIM);
  expect(narrowingText()).not.toMatch(/すべて取り消/u);
  // 一覧も取れない。続ける操作は残る。
  expect(await screen.findByTestId("list-unconfirmed")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "承認し直しを続ける" }));
  await waitFor(() => {
    expect(mocks.resumeApprovals).toHaveBeenCalledTimes(3);
  });
  await waitFor(() => {
    expect(screen.getByRole("button", { name: "承認し直しを続ける" })).toBeTruthy();
  });
  expect(phase()).toBe("unconfirmed");
});

test("N2: refreshing the list settles a saved re-approval from the resume's result", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValueOnce([wideRow]).mockResolvedValue([emptiedRow]);
  mocks.revokeRange.mockRejectedValueOnce(
    new NarrowedOnly(new ApiFailure("unavailable"), client, narrowedAt, "paused", mine),
  );
  saved("provisional");
  mocks.resumeApprovals.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  await waitFor(() => {
    expect(phase()).toBe("paused");
  });
  await waitForListIdle();
  mocks.resumeApprovals.mockImplementationOnce((_, settled) => {
    settled?.(mine);
    return Promise.resolve(1);
  });
  saved("none");
  await user.click(screen.getByRole("button", { name: "一覧を更新する" }));
  await waitFor(() => {
    expect(phase()).toBe("reapproved");
  });
  expect(screen.queryByRole("button", { name: "承認し直しを続ける" })).toBeNull();
  // 自分の承認し直しの完了は、縮小の様子として伝え、別の「中断していた承認」とは数えない。
  expect(screen.queryByText("中断していた承認を完了しました。")).toBeNull();
});

test("N2: a re-approval stopped by a later revoke says so and never claims everything is revoked", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValueOnce([wideRow]).mockResolvedValue([emptiedRow]);
  mocks.revokeRange.mockRejectedValueOnce(
    new NarrowedOnly(new ApiFailure("conflict", 409), client, narrowedAt, "stopped"),
  );
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  await waitFor(() => {
    expect(phase()).toBe("stopped");
  });
  // 明示的な停止は、この操作の結果としてだけ言う（許可の今の効力としては言わない）。
  expect(narrowingText()).toContain("この操作は止まりました（この操作で許可は付与されません）");
  expect(narrowingText()).not.toMatch(EFFECT_CLAIM);
  expect(narrowingText()).not.toMatch(/すべて取り消/u);
  expect(screen.queryByRole("button", { name: "承認し直しを続ける" })).toBeNull();
});

test("M2a: when another tab finished the same operation and cleared the saved data, the screen verifies it instead of claiming it stopped", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValueOnce([wideRow]).mockResolvedValue([emptiedRow]);
  mocks.revokeRange.mockRejectedValueOnce(
    new NarrowedOnly(new ApiFailure("unavailable"), client, narrowedAt, "paused", mine),
  );
  saved("provisional");
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  await waitFor(() => {
    expect(phase()).toBe("paused");
  });
  // 別のタブが同じ操作を終えて保存を消した（この画面の再開は何も報告しない）。保存が無いことは根拠にしない:
  // 手元の操作で照合し、この操作の確定を確かめた。
  await waitForListIdle();
  mocks.savedNarrowings.mockReturnValue([]);
  mocks.reapprovalOutcome.mockResolvedValue("reapproved");
  await user.click(screen.getByRole("button", { name: "一覧を更新する" }));
  await waitFor(() => {
    expect(phase()).toBe("reapproved");
  });
  expect(mocks.reapprovalOutcome).toHaveBeenLastCalledWith(expect.anything(), mine);
  expect(narrowingText()).not.toContain("止まりました");
});

test("M2a: an ambiguous failure reported by the resume is classified by the same check, not by the saved data", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([emptiedRow]);
  saved("unconfirmed");
  const lost = new ApiFailure("unavailable");
  mocks.resumeApprovals.mockImplementationOnce((_, settled) => {
    settled?.(mine, lost);
    mocks.savedNarrowings.mockReturnValue([]);
    return Promise.reject(lost);
  });
  mocks.reapprovalOutcome.mockResolvedValue("unconfirmed");
  render(Page);
  await waitFor(() => {
    expect(mocks.reapprovalOutcome).toHaveBeenCalledWith(expect.anything(), mine, lost);
  });
  await waitFor(() => {
    expect(phase()).toBe("unconfirmed");
  });
  expect(narrowingText()).not.toContain("止まりました");
  expect(screen.getByRole("button", { name: "承認し直しを続ける" })).toBeTruthy();
});

test("M1a: an unconfirmed re-approval does not say the kept grants are paused; the current effect is the list's value", async () => {
  protocol.value = 2;
  // 別のタブの kind ON が確定し、一覧（検証済み）では kind 6 が確認なしで署名する。
  const turnedOn = { ...row(false), permissionsV2: { signKinds: [6], crypto: [] } };
  mocks.listClients.mockResolvedValue([turnedOn]);
  saved("unconfirmed");
  const lost = new ApiFailure("unavailable");
  mocks.resumeApprovals.mockImplementation((_, settled) => {
    settled?.(mine, lost);
    return Promise.reject(lost);
  });
  render(Page);
  await waitFor(() => {
    expect(phase()).toBe("unconfirmed");
  });
  expect(narrowingText()).toContain("残す許可の承認し直しは、まだ確定していません");
  expect(narrowingText()).not.toMatch(EFFECT_CLAIM);
  expect(screen.getByRole("button", { name: "承認し直しを続ける" })).toBeTruthy();
  // 許可の今の効力は、一覧の実際の値（kind 6 は確認なしで署名）で示す。
  expect(await currentEffect()).not.toContain("なし（署名のたびに確認）");
});

test("M2: a resume that cannot verify this operation's confirmation is not shown as re-approved", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([emptiedRow]);
  saved("unconfirmed");
  mocks.resumeApprovals.mockImplementationOnce((_, settled) => {
    const failure = new ApprovalUnconfirmed("op");
    settled?.(mine, failure);
    saved("none");
    return Promise.reject(failure);
  });
  render(Page);
  await waitFor(() => {
    expect(phase()).toBe("unknown");
  });
  expect(narrowingText()).not.toContain("承認し直しました");
  expect(screen.queryByText(/中断していた承認を完了できませんでした/u)).toBeNull();
});

test("M3: a remounted page restores the saved re-approval without any row and resumes it from a row-independent notice", async () => {
  protocol.value = 2;
  // 開き直したページ: 保存した承認し直しはあるが、一覧の取得も失敗し、表示する行が無い。
  mocks.listClients.mockRejectedValue(new ApiFailure("unavailable"));
  saved("provisional");
  mocks.resumeApprovals.mockImplementationOnce((_, settled) => {
    const failure = new ApiFailure("unavailable");
    settled?.(mine, failure);
    return Promise.reject(failure);
  });
  render(Page);
  const user = userEvent.setup();
  await waitFor(() => {
    expect(phase()).toBe("paused");
  });
  expect(screen.queryByRole("button", { name: "権限" })).toBeNull();
  // どのアプリの操作かを、行に依らずに出す。
  expect(screen.getByTestId("narrowing").dataset["client"]).toBe(client);
  expect(narrowingText()).toContain(client.slice(0, 8));
  expect(screen.queryByText(/中断していた承認を完了できませんでした/u)).toBeNull();
  mocks.resumeApprovals.mockImplementationOnce((_, settled) => {
    settled?.(mine);
    return Promise.resolve(1);
  });
  saved("none");
  await user.click(screen.getByRole("button", { name: "承認し直しを続ける" }));
  await waitFor(() => {
    expect(phase()).toBe("reapproved");
  });
});

test("M3: another app's operation keeps this app's saved re-approval and its resume button", async () => {
  protocol.value = 2;
  const other = "cd".repeat(32);
  mocks.listClients.mockResolvedValue([emptiedRow, { ...row(false), client: other }]);
  saved("provisional");
  mocks.resumeApprovals.mockImplementation((_, settled) => {
    const failure = new ApiFailure("unavailable");
    settled?.(mine, failure);
    return Promise.reject(failure);
  });
  render(Page);
  const user = userEvent.setup();
  await waitFor(() => {
    expect(phase()).toBe("paused");
  });
  // 別のアプリを、その権限の欄からブロックする。
  const [, otherPermissions] = await screen.findAllByRole("button", { name: "権限" });
  await user.click(required(otherPermissions, "the other app's 権限 button"));
  await user.click(sheet().getByRole("button", { name: "ブロックする" }));
  await confirmIn(user, "このアプリをブロックしますか？", "ブロックする");
  await waitFor(() => {
    expect(mocks.restrictClient).toHaveBeenCalledWith(expect.anything(), other, "block", 3);
  });
  await waitFor(() => {
    expect(mocks.resumeApprovals).toHaveBeenCalledTimes(2);
  });
  await waitFor(() => {
    expect(phase()).toBe("paused");
  });
  expect(screen.getByTestId("narrowing").dataset["client"]).toBe(client);
  expect(screen.getByRole("button", { name: "承認し直しを続ける" })).toBeTruthy();
});

test("N2 legacy (API 1): a narrowing edit is a two-step narrowing and reports the re-approval", async () => {
  const edited = Promise.withResolvers<string>();
  mocks.saveGrant.mockReturnValueOnce(edited.promise);
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  await user.click(screen.getByRole("button", { name: "詳しく設定する" }));
  // kind 1 の署名を外す（合計の許可が減る）。
  await user.click(screen.getByLabelText(/イベントに署名する/u));
  await user.click(screen.getByRole("button", { name: "この権限にする" }));
  await waitFor(() => {
    expect(phase()).toBe("narrowing");
  });
  expect(mocks.saveGrant).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ client, permissions: row(false).permissions }),
    expect.objectContaining({ methods: ["get_public_key"] }),
  );
  edited.resolve("reapproved");
  await waitFor(() => {
    expect(phase()).toBe("reapproved");
  });
});

test("L73: a pause verified before another tab's ON is not stated as the current effect; the newer list shows the kind allowed", async () => {
  protocol.value = 2;
  // A の照合（仮の記録だけ・空の許可・同じ接続の位置）は paused。そのあと一覧を取るまでに、B の kind ON が確定する。
  const turnedOn = { ...row(false), permissionsV2: { signKinds: [6], crypto: [] } };
  mocks.listClients.mockResolvedValueOnce([emptiedRow]).mockResolvedValue([turnedOn]);
  saved("provisional");
  const lost = new ApiFailure("unavailable");
  mocks.resumeApprovals.mockImplementation((_, settled) => {
    settled?.(mine, lost);
    return Promise.reject(lost);
  });
  render(Page);
  const user = userEvent.setup();
  await waitForListIdle();
  await user.click(refreshButton());
  await waitFor(() => {
    expect(mocks.listClients).toHaveBeenCalledTimes(2);
  });
  await waitFor(() => {
    expect(phase()).toBe("paused");
  });
  await waitForListIdle();
  expect(await currentEffect()).not.toContain("なし（署名のたびに確認）");
  // 通知は、この操作の未確定と、続ける操作だけ。許可の今の効力（止まっている）を言わない。
  expect(narrowingText()).toContain("残す許可の承認し直しは、まだ確定していません");
  expect(narrowingText()).not.toMatch(EFFECT_CLAIM);
  expect(screen.getByRole("button", { name: "承認し直しを続ける" })).toBeTruthy();
});

// ───── I3b-2t PR-1（設計 5.1.1）: 「止まった」は R1 の証拠があるときだけ。それ以外は未確認と、続ける手段 ─────

const cancelCopy: PendingApproval = { ...mine, stage: "cancel", cancelReason: "conflict" };
/** 保存に写しがあると確かめたときだけの文（一覧の更新で続ける、L73）。 */
const SAVED_TEXT = "この端末に保存したので、ページを閉じても「一覧を更新する」で続けられます。";

/** 失敗の種類のとおりの分類（`reapprovalOutcome` の、失敗を渡したときの規則）。 */
function outcomeOf(cause: unknown): ClientReapproval.ReapprovalState {
  if (cause instanceof ApprovalStopped) return "stopped";
  return cause instanceof CancelPending ? "cancelling" : "unknown";
}
const LEGACY_NOTE = "取り消しの前に許可した処理が、すぐ後に終わることがあります。";

test("R4: after a conflict whose cancel is not confirmed, the screen says the start was not accepted and offers to continue the cancel, never that it stopped", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValueOnce([wideRow]).mockResolvedValue([emptiedRow]);
  const failure = new CancelPending(cancelCopy, "conflict", false);
  mocks.revokeRange.mockRejectedValueOnce(
    new NarrowedOnly(failure, client, narrowedAt, "cancelling", cancelCopy),
  );
  // 取り消しの追記は、まだ確かめられない（続けても同じ）。結果の分類は、失敗の種類のとおり。
  mocks.continueApproval.mockRejectedValue(failure);
  mocks.reapprovalOutcome.mockImplementation((_settings, _op, cause) =>
    Promise.resolve(outcomeOf(cause)),
  );
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  await waitFor(() => {
    expect(phase()).toBe("cancelling");
  });
  expect(narrowingText()).toContain("取り消しは確定しました。");
  expect(narrowingText()).toContain(
    "この開始の要求は受け付けられませんでした。取り消しが確定したか、まだ確認できていません。",
  );
  expect(narrowingText()).not.toMatch(/止まりました|付与されません/u);
  expect(screen.queryByTestId("residue")).toBeNull();
  // 取り消しを続ける: 保存に写しが無くても、メモリの cancel の写しで続け、R1 を確かめてから止まったと言う。
  mocks.continueApproval.mockRejectedValueOnce(new ApprovalStopped("op"));
  await user.click(screen.getByRole("button", { name: "取り消しを続ける" }));
  await waitFor(() => {
    expect(phase()).toBe("stopped");
  });
  expect(mocks.continueApproval).toHaveBeenCalledWith(expect.anything(), cancelCopy);
  expect(narrowingText()).toContain("この操作は止まりました（この操作で許可は付与されません）");
  // 版 2 では、確定の前に許可した処理についての添え書きを出さない（head に結び付いた認可で満たす）。
  expect(narrowingText()).not.toContain(LEGACY_NOTE);
});

test("R3: a copy past its deadline says it will not continue and that the cancel is not yet confirmed", async () => {
  protocol.value = 2;
  const expired: PendingApproval = { ...mine, stage: "cancel", cancelReason: "expired" };
  mocks.savedNarrowings.mockReturnValue([expired]);
  mocks.listClients.mockResolvedValue([emptiedRow]);
  mocks.resumeApprovals.mockImplementation((_settings, settled) => {
    settled?.(expired, new CancelPending(expired, "expired", false));
    return Promise.reject(new CancelPending(expired, "expired", false));
  });
  mocks.reapprovalOutcome.mockResolvedValue("expired");
  render(Page);
  await waitFor(() => {
    expect(phase()).toBe("expired");
  });
  expect(narrowingText()).toContain(
    "期限を過ぎたので、この承認し直しは続けません。取り消しが確定したか、まだ確認できていません。",
  );
  expect(screen.getByRole("button", { name: "取り消しを続ける" })).toBeTruthy();
  expect(narrowingText()).not.toMatch(/止まりました/u);
});

test("R5: when neither the cancel copy nor its removal could be written, the screen says an old operation may remain", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValueOnce([wideRow]).mockResolvedValue([emptiedRow]);
  const failure = new CancelPending(cancelCopy, "conflict", true);
  mocks.revokeRange.mockRejectedValueOnce(
    new NarrowedOnly(failure, client, narrowedAt, "cancelling", cancelCopy),
  );
  mocks.continueApproval.mockRejectedValue(new CancelPending(cancelCopy, "conflict", false));
  mocks.reapprovalOutcome.mockResolvedValue("cancelling");
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  expect((await screen.findByTestId("residue")).textContent).toContain(
    "この端末に古い操作が残っているかもしれません。閉じると取り消しを引き継げません。",
  );
});

test("legacy (API 1): a verified stop and a confirmed block carry the note on work allowed before the cancel; shared (API 2) does not", async () => {
  mocks.listClients
    .mockResolvedValueOnce([row(false)])
    .mockResolvedValue([
      { ...row(false), permissions: { methods: ["sign_event"], kinds: [{ from: 1, to: 1 }] } },
    ]);
  mocks.saveGrant.mockRejectedValueOnce(
    new NarrowedOnly(new ApprovalStopped("op"), client, narrowedAt, "stopped"),
  );
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  await user.click(screen.getByRole("button", { name: "詳しく設定する" }));
  await user.click(screen.getByLabelText(/^公開鍵を教える/u));
  await user.click(screen.getByRole("button", { name: "この権限にする" }));
  await waitFor(() => {
    expect(phase()).toBe("stopped");
  });
  expect(narrowingText()).toContain(
    `この操作は止まりました（この操作で許可は付与されません）。${LEGACY_NOTE}`,
  );
  await waitForListIdle();
  const [block] = await sheet().findAllByRole("button", { name: "ブロックする" });
  await user.click(required(block, "block button"));
  // 版 1 のブロックの確かめの窓も、同じ添え書きを持つ（8 章の 2）。
  expect(
    (await screen.findByRole("alertdialog", { name: "このアプリをブロックしますか？" }))
      .textContent,
  ).toContain(LEGACY_NOTE);
  await confirmIn(user, "このアプリをブロックしますか？", "ブロックする");
  expect(await screen.findByText(`ブロックしました。${LEGACY_NOTE}`)).toBeTruthy();

  cleanup();
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([wideRow]);
  render(Page);
  await user.click(await screen.findByRole("button", { name: "権限" }));
  await user.click(sheet().getByRole("button", { name: "ブロックする" }));
  expect(
    (await screen.findByRole("alertdialog", { name: "このアプリをブロックしますか？" }))
      .textContent,
  ).not.toContain(LEGACY_NOTE);
  await confirmIn(user, "このアプリをブロックしますか？", "ブロックする");
  expect(await screen.findByText("ブロックしました。")).toBeTruthy();
  expect(screen.queryByText(new RegExp(LEGACY_NOTE, "u"))).toBeNull();
});

test("R5: an operation saved by a newer version of the page is left alone with a note to continue there", async () => {
  mocks.newerOperations.mockReturnValue(["op"]);
  render(Page);
  expect((await screen.findByTestId("newer-copies")).textContent).toContain(
    "新しい版のページで続けてください",
  );
});

test("single-step approvals: a cancel not yet confirmed, an unverified outcome and a stale list are told as such", async () => {
  mocks.listClients.mockResolvedValue([row(true)]);
  render(Page);
  const user = userEvent.setup();
  // 二回目からは、開いたままのシートの「ブロックを解除する」で解除の欄を開き直す（カードと同じ名前の二つ目）。
  const unblock = async () => {
    await waitForListIdle();
    const [opener] = (
      await screen.findAllByRole("button", { name: "ブロックを解除する" })
    ).toReversed();
    await user.click(required(opener, "unblock button"));
    await user.click(screen.getByRole("button", { name: "解除して承認する" }));
  };
  // 保存に cancel の写しがあると確かめた取り消し（PR-3: 操作に結び付けた通知で言い、一覧の更新で続けると言う）。
  const savedCancel = new CancelPending(
    { ...cancelCopy, kind: "unblock" },
    "conflict",
    false,
    undefined,
    true,
  );
  mocks.approveClient.mockRejectedValueOnce(savedCancel);
  mocks.continueApproval.mockRejectedValue(savedCancel);
  mocks.reapprovalOutcome.mockImplementation((_settings, _op, cause) =>
    Promise.resolve(outcomeOf(cause)),
  );
  await unblock();
  const notice = await screen.findByTestId("earlier-narrowing");
  await waitFor(() => {
    expect(notice.dataset["phase"]).toBe("cancelling");
  });
  expect(notice.textContent).toContain(
    "この開始の要求は受け付けられませんでした。取り消しが確定したか、まだ確認できていません。",
  );
  expect(notice.textContent).toContain(SAVED_TEXT);
  expect(within(notice).getByRole("button", { name: "取り消しを続ける" })).toBeTruthy();
  expect(screen.queryByText(/止まりました/u)).toBeNull();
  mocks.approveClient.mockRejectedValueOnce(new ApprovalUnconfirmed("op"));
  await unblock();
  expect(
    await screen.findByText("この操作の結果を確かめられません。今の許可は一覧で確かめてください。"),
  ).toBeTruthy();
  mocks.approveClient.mockRejectedValueOnce(new ApprovalBasisStale());
  await unblock();
  expect(
    await screen.findByText(/表示している一覧が古いため、操作を始めませんでした/u),
  ).toBeTruthy();
});

test("t221-4: when the provisional record's append result is unknown, the screen says the outcome cannot be verified, not that nothing was sent", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValueOnce([wideRow]).mockResolvedValue([emptiedRow]);
  mocks.revokeRange.mockRejectedValueOnce(
    new NarrowedOnly(
      new ProvisionalUnknown(
        { ...mine, stage: "provisional", sentHead: { seq: 42, hash: "00".repeat(32) } },
        true,
        new ApiFailure("unavailable"),
      ),
      client,
      narrowedAt,
      "unknown",
    ),
  );
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  await waitFor(() => {
    expect(phase()).toBe("unknown");
  });
  expect(narrowingText()).toContain(
    "この操作の結果を確かめられません。今の許可は一覧で確かめてください。",
  );
  expect(narrowingText()).not.toContain("この操作は承認し直しをしていません");
  expect(screen.getByRole("button", { name: "一覧を更新する" })).toBeTruthy();
});

// ───── 差し戻し 2（t221-2）: 保存を読めなくても、メモリの取り消しを同じ画面で続けられる ─────

test.each([
  ["savedNarrowings", () => mocks.savedNarrowings],
  ["newerOperations", () => mocks.newerOperations],
] as const)(
  "t221-2: when %s cannot read the storage, the screen keeps the cancel in memory, stays usable and continues the cancel",
  async (_name, broken) => {
    protocol.value = 2;
    mocks.listClients.mockResolvedValueOnce([wideRow]).mockResolvedValue([emptiedRow]);
    const failure = new CancelPending(cancelCopy, "conflict", true);
    // 開始の要求が conflict を受けた時点から、保存の読み書きが失敗する。最初の取り消しの追記も確かめられない。
    mocks.revokeRange.mockImplementationOnce(() => {
      broken().mockImplementation(() => {
        throw new Error("storage gone");
      });
      return Promise.reject(
        new NarrowedOnly(failure, client, narrowedAt, "cancelling", cancelCopy),
      );
    });
    mocks.continueApproval.mockRejectedValue(failure);
    mocks.reapprovalOutcome.mockImplementation((_settings, _op, cause) =>
      Promise.resolve(outcomeOf(cause)),
    );
    render(Page);
    const user = userEvent.setup();
    await revokeWide(user);
    await waitFor(() => {
      expect(phase()).toBe("cancelling");
    });
    // 操作のあとの読み直しが失敗しても、画面は使える（busy を解く）。古い写しの警告も残る。
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "取り消しを続ける" })).toHaveProperty(
        "disabled",
        false,
      );
    });
    await waitForListIdle();
    expect(screen.getByTestId("residue")).toBeTruthy();
    // 保存を読めないままでも、メモリの cancel の写しで取り消しを続け、ログで確かめてから止まったと言う。
    mocks.continueApproval.mockRejectedValueOnce(new ApprovalStopped("op"));
    await user.click(screen.getByRole("button", { name: "取り消しを続ける" }));
    await waitFor(() => {
      expect(phase()).toBe("stopped");
    });
    expect(mocks.continueApproval).toHaveBeenCalledWith(expect.anything(), cancelCopy);
  },
);

// ───── PR-2（I3b-2t）: 追記のあいまいな失敗・provisional・操作ごとのメモリの写し ─────

const { RevokeUnsettled } = await vi.importActual<typeof ClientPermissions>(
  "../../lib/ui/client-permissions.ts",
);

test("PR-2: a provisional record verified absent at sentHead's successor says no re-approval record was written, without a stop or a resume", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValueOnce([wideRow]).mockResolvedValue([emptiedRow]);
  mocks.revokeRange.mockRejectedValueOnce(
    new NarrowedOnly(new Error("not recorded"), client, narrowedAt, "not_recorded"),
  );
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  await waitFor(() => {
    expect(phase()).toBe("not_recorded");
  });
  expect(narrowingText()).toContain("取り消しは確定しました。");
  expect(narrowingText()).toContain("承認し直しの記録は書かれていません。");
  expect(narrowingText()).not.toMatch(/止まりました|付与されません|承認し直しました/u);
  expect(screen.queryByRole("button", { name: "承認し直しを続ける" })).toBeNull();
  expect(screen.queryByRole("button", { name: "取り消しを続ける" })).toBeNull();
});

test.each([
  [undefined, "取り消しが記録されたか、まだ確認できていません。今の許可は一覧で確かめてください。"],
  [false, "取り消しは記録されていません（この操作では許可を変えていません）。"],
] as const)(
  "PR-2 L-c: a first-step revoke whose result was unknown (recorded: %s) is told as such, never as revoked",
  async (recorded, text) => {
    protocol.value = 2;
    mocks.listClients.mockResolvedValue([wideRow]);
    mocks.revokeRange.mockRejectedValueOnce(new RevokeUnsettled(client, recorded));
    render(Page);
    const user = userEvent.setup();
    await revokeWide(user);
    expect((await screen.findByRole("alert")).textContent).toContain(text);
    expect(screen.queryByTestId("narrowing")).toBeNull();
    expect(screen.queryByText(/取り消しは確定しました|取り消しました/u)).toBeNull();
    expect(screen.getByRole("button", { name: "一覧を更新する" })).toBeTruthy();
  },
);

test("PR-2: a single-step approval whose provisional record is still unknown says it is not yet confirmed, and whether it can be continued", async () => {
  const provisional: PendingApproval = {
    ...mine,
    stage: "provisional",
    sentHead: { seq: 42, hash: "00".repeat(32) },
  };
  mocks.listClients.mockResolvedValue([row(true)]);
  mocks.approveClient.mockRejectedValueOnce(new ProvisionalUnknown(provisional, true));
  // 操作のあとの自動の再開でも、まだ分からない（写しは保存にある）。
  mocks.continueApproval.mockImplementation((_settings, op) =>
    Promise.reject(new ProvisionalUnknown(op, true)),
  );
  mocks.reapprovalOutcome.mockResolvedValue("unconfirmed");
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "ブロックを解除する" }));
  await user.click(screen.getByRole("button", { name: "解除して承認する" }));
  // PR-3: 単段の操作も、操作に結び付けた通知で言う（全体の通知に重ねない）。保存を確かめたので、一覧の更新で続くと言う。
  const notice = await screen.findByTestId("earlier-narrowing");
  await waitFor(() => {
    expect(notice.textContent).toContain(SAVED_TEXT);
  });
  expect(notice.textContent).toContain("この操作は、まだ確定していません");
  expect(notice.textContent).not.toMatch(/止まりました|付与されません|承認していません/u);
  expect(notice.textContent).not.toMatch(/ページを閉じると続けられない/u);
  expect(within(notice).getByRole("button", { name: "この操作を続ける" })).toBeTruthy();
  expect(document.querySelector("p.error")).toBeNull();
});

test("PR-2 R5: the next narrowing of the same app keeps the earlier operation's unsaved cancel copy and goes on cancelling it", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([wideRow]);
  // 1 回目: conflict のあと、取り消しも保存も書けない（保存には写しが無い。メモリの cancel の写しだけ）。
  const failure = new CancelPending(cancelCopy, "conflict", false);
  mocks.revokeRange.mockRejectedValueOnce(
    new NarrowedOnly(failure, client, narrowedAt, "cancelling", cancelCopy),
  );
  mocks.continueApproval.mockRejectedValue(failure);
  mocks.reapprovalOutcome.mockImplementation((_settings, _op, cause) =>
    Promise.resolve(outcomeOf(cause)),
  );
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  await waitFor(() => {
    expect(phase()).toBe("cancelling");
  });
  // 2 回目: 同じアプリで、別の 2 段の縮小を始める（こちらは確定した）。
  await waitForListIdle();
  mocks.revokeRange.mockResolvedValueOnce("reapproved");
  mocks.continueApproval.mockClear();
  mocks.continueApproval.mockRejectedValueOnce(new ApprovalStopped(cancelCopy.operationId));
  await user.click(await screen.findByRole("button", { name: "範囲をまとめて取り消す" }));
  await waitFor(() => {
    expect(phase()).toBe("reapproved");
  });
  // 前の操作は上書きされず、操作ごとのメモリの写しで取り消しを続け、ログで確かめてから止まったと言う。
  await waitFor(() => {
    expect(mocks.continueApproval).toHaveBeenCalledWith(expect.anything(), cancelCopy);
  });
  await waitFor(() => {
    expect(screen.getByTestId("earlier-narrowing").dataset["phase"]).toBe("stopped");
  });
  expect(screen.getByTestId("earlier-narrowing").textContent).toContain(
    "この操作は止まりました（この操作で許可は付与されません）",
  );
  expect(narrowingText()).toContain("残す許可を承認し直しました");
});

test("PR-2 R5: an earlier operation still not settled keeps its own notice and button after the next narrowing", async () => {
  protocol.value = 2;
  // 前の試験の一度きりの応答を持ち越さない。
  mocks.continueApproval.mockReset();
  mocks.listClients.mockResolvedValue([wideRow]);
  const failure = new CancelPending(cancelCopy, "conflict", true);
  mocks.revokeRange.mockRejectedValueOnce(
    new NarrowedOnly(failure, client, narrowedAt, "cancelling", cancelCopy),
  );
  mocks.continueApproval.mockRejectedValue(failure);
  mocks.reapprovalOutcome.mockImplementation((_settings, _op, cause) =>
    Promise.resolve(outcomeOf(cause)),
  );
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  await waitFor(() => {
    expect(phase()).toBe("cancelling");
  });
  await waitForListIdle();
  mocks.revokeRange.mockRejectedValueOnce(new ApiFailure("conflict", 409));
  await user.click(await screen.findByRole("button", { name: "範囲をまとめて取り消す" }));
  const earlierNotice = await screen.findByTestId("earlier-narrowing");
  await waitFor(() => {
    expect(earlierNotice.dataset["phase"]).toBe("cancelling");
  });
  expect(earlierNotice.textContent).toContain("取り消しが確定したか、まだ確認できていません。");
  expect(within(earlierNotice).getByTestId("residue")).toBeTruthy();
  expect(within(earlierNotice).getByRole("button", { name: "取り消しを続ける" })).toBeTruthy();
});

test("PR-2 (gate nit): a verified stop in API 1 carries the note on work allowed before the cancel only once", async () => {
  protocol.value = 1;
  mocks.listClients
    .mockResolvedValueOnce([row(false)])
    .mockResolvedValue([
      { ...row(false), permissions: { methods: ["sign_event"], kinds: [{ from: 1, to: 1 }] } },
    ]);
  mocks.saveGrant.mockRejectedValueOnce(
    new NarrowedOnly(new ApprovalStopped("op"), client, narrowedAt, "stopped"),
  );
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  await user.click(screen.getByRole("button", { name: "詳しく設定する" }));
  await user.click(screen.getByLabelText(/^公開鍵を教える/u));
  await user.click(screen.getByRole("button", { name: "この権限にする" }));
  await waitFor(() => {
    expect(phase()).toBe("stopped");
  });
  // 「取り消しは確定しました」と「止まりました」の一つの通知に、添え書きは一度だけ（「止まりました」の行）。
  expect(narrowingText().split(LEGACY_NOTE)).toHaveLength(2);
  expect(narrowingText()).toContain(
    `この操作は止まりました（この操作で許可は付与されません）。${LEGACY_NOTE}`,
  );
});

// ───── 差し戻し 1（t229）: 復元でメモリの写しを失わない・保存していない仮記録の案内 ─────

test("t229-1: restoring another tab's narrowing of the same app keeps this tab's memory-only cancel copy and goes on cancelling it", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([wideRow]);
  mocks.continueApproval.mockReset();
  // このタブ: conflict のあと、取り消しも保存も書けない（保存には写しが無い。メモリの cancel の写しだけ）。
  mocks.revokeRange.mockRejectedValueOnce(
    new NarrowedOnly(
      new CancelPending(cancelCopy, "conflict", false),
      client,
      narrowedAt,
      "cancelling",
      cancelCopy,
    ),
  );
  mocks.continueApproval.mockImplementation((_settings, op) =>
    Promise.reject(new CancelPending(op, "conflict", false)),
  );
  mocks.reapprovalOutcome.mockImplementation((_settings, _op, cause) =>
    Promise.resolve(outcomeOf(cause)),
  );
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  await waitFor(() => {
    expect(phase()).toBe("cancelling");
  });
  // 別のタブが、同じアプリの別の 2 段の縮小 Y を残した（保存が使えるようになった）。
  await waitForListIdle();
  const other: PendingApproval = {
    ...mine,
    operationId: "other",
    stage: "cancel",
    cancelReason: "conflict",
    shown: { permissions: { signKinds: [], crypto: [] }, connectionSeq: 0, narrowedAt: 77 },
  };
  mocks.savedNarrowings.mockReturnValue([other]);
  mocks.continueApproval.mockClear();
  await user.click(screen.getByRole("button", { name: "一覧を更新する" }));
  // Y は復元される。このタブのメモリだけの X は、操作ごとに残り、取り消しを続ける。
  await waitFor(() => {
    expect(screen.getByTestId("earlier-narrowing").dataset["phase"]).toBe("cancelling");
  });
  expect(mocks.continueApproval).toHaveBeenCalledWith(expect.anything(), cancelCopy);
  expect(
    within(screen.getByTestId("earlier-narrowing")).getByRole("button", {
      name: "取り消しを続ける",
    }),
  ).toBeTruthy();
});

test.each([
  [false, "この端末に保存できなかったため、ページを閉じると続けられません。"],
  [undefined, "この端末の保存を確かめられないため、ページを閉じると続けられないことがあります。"],
] as const)(
  "t229-3: a single-step provisional record not known to be saved (saved: %s) is never told to continue from the list; it says so and offers to continue now",
  async (stored, text) => {
    const provisional: PendingApproval = {
      ...mine,
      stage: "provisional",
      sentHead: { seq: 42, hash: "00".repeat(32) },
    };
    mocks.continueApproval.mockReset();
    mocks.listClients.mockResolvedValue([row(true)]);
    mocks.approveClient.mockRejectedValueOnce(new ProvisionalUnknown(provisional, stored));
    mocks.continueApproval.mockImplementation((_settings, op) =>
      Promise.reject(new ProvisionalUnknown(op, stored)),
    );
    mocks.reapprovalOutcome.mockResolvedValue("unconfirmed");
    render(Page);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "ブロックを解除する" }));
    await user.click(screen.getByRole("button", { name: "解除して承認する" }));
    // この操作の様子は、操作に結び付けた通知だけで言う（全体の通知に同じ操作の文を重ねない、差し戻し 2）。
    // 今続ける手段: このページのメモリの写しで続ける。
    const notice = await screen.findByTestId("earlier-narrowing");
    expect(screen.queryByText(/「一覧を更新する」で続けます/u)).toBeNull();
    expect(notice.textContent).toContain(text);
    expect(notice.textContent).not.toContain("取り消しは確定しました");
    mocks.continueApproval.mockClear();
    await user.click(within(notice).getByRole("button", { name: "この操作を続ける" }));
    await waitFor(() => {
      expect(mocks.continueApproval).toHaveBeenCalledWith(expect.anything(), provisional);
    });
  },
);

// ───── 差し戻し 2（t229-2）: 操作に結び付けた表示（L73） ─────

const provisionalCopy: PendingApproval = {
  ...mine,
  stage: "provisional",
  sentHead: { seq: 42, hash: "00".repeat(32) },
};
const UNSAVED_TEXT = "この端末に保存できなかったため、ページを閉じると続けられません。";
const SAVE_UNKNOWN_TEXT =
  "この端末の保存を確かめられないため、ページを閉じると続けられないことがあります。";

/** 注意文の中で「」で示した名前のうち、ボタンとして無いもの（表示していないボタンを案内しない）。 */
function missingButtons(note: string, scope: HTMLElement): string[] {
  const names = [...note.matchAll(/「([^」]+)」/gu)].map((match) => match[1] ?? "");
  const shown = new Set(
    within(scope)
      .queryAllByRole("button")
      .map((button) => button.textContent.trim()),
  );
  return names.filter((name) => !shown.has(name));
}

test("t229-2-1: a single-step provisional record confirmed by the automatic resume right after it no longer says it is unconfirmed anywhere", async () => {
  mocks.continueApproval.mockReset();
  mocks.listClients.mockResolvedValue([row(true)]);
  mocks.approveClient.mockRejectedValueOnce(new ProvisionalUnknown(provisionalCopy, false));
  // 操作のあとの自動の再開で、同じ操作を確かめて確定した。
  mocks.continueApproval.mockResolvedValue(null);
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "ブロックを解除する" }));
  await user.click(screen.getByRole("button", { name: "解除して承認する" }));
  await waitFor(() => {
    expect(screen.getByTestId("earlier-narrowing").dataset["phase"]).toBe("reapproved");
  });
  expect(screen.getByTestId("earlier-narrowing").textContent).toContain("この操作は確定しました");
  // 同じ操作について、未確定・保存していない・続ける、を同時に言わない。
  expect(screen.queryByText(/まだ確定していません/u)).toBeNull();
  expect(screen.queryByText(new RegExp(UNSAVED_TEXT, "u"))).toBeNull();
  expect(screen.queryByText(/この操作を続ける/u)).toBeNull();
});

test("t229-2-2: while the storage still cannot be read, retrying keeps this operation's note that closing the page may lose it; once the copy is saved the note goes", async () => {
  mocks.continueApproval.mockReset();
  mocks.listClients.mockResolvedValue([row(true)]);
  mocks.approveClient.mockRejectedValueOnce(new ProvisionalUnknown(provisionalCopy, undefined));
  // 保存を読めないあいだ、承認の流れは provisional のメモリの写しを進めない（storage_failed）。保存の状況も読めない。
  mocks.continueApproval.mockRejectedValue(new ApiFailure("storage_failed"));
  // oxlint-disable-next-line unicorn/no-useless-undefined -- 保存を読めないことを、値 undefined で表す
  mocks.copySaved.mockReturnValue(undefined);
  mocks.reapprovalOutcome.mockResolvedValue("unconfirmed");
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "ブロックを解除する" }));
  await user.click(screen.getByRole("button", { name: "解除して承認する" }));
  const notice = await screen.findByTestId("earlier-narrowing");
  await waitFor(() => {
    expect(notice.textContent).toContain(SAVE_UNKNOWN_TEXT);
  });
  // 続けても、まだ保存を読めない: 注意は残る。
  await user.click(within(notice).getByRole("button", { name: "この操作を続ける" }));
  await waitFor(() => {
    expect(mocks.continueApproval).toHaveBeenCalledTimes(2);
  });
  expect(screen.getByTestId("earlier-narrowing").textContent).toContain(SAVE_UNKNOWN_TEXT);
  expect(screen.getByTestId("earlier-narrowing").dataset["phase"]).toBe("unconfirmed");
  // 保存を読めるようになり、写しがあると確かめた（まだ確定はしていない）: 閉じると続けられない、とは言わない。
  mocks.continueApproval.mockRejectedValue(new ProvisionalUnknown(provisionalCopy, true));
  await user.click(
    within(screen.getByTestId("earlier-narrowing")).getByRole("button", {
      name: "この操作を続ける",
    }),
  );
  await waitFor(() => {
    expect(mocks.continueApproval).toHaveBeenCalledTimes(3);
  });
  await waitFor(() => {
    expect(screen.getByTestId("earlier-narrowing").textContent).not.toContain(SAVE_UNKNOWN_TEXT);
  });
  expect(screen.getByTestId("earlier-narrowing").dataset["phase"]).toBe("unconfirmed");
});

test("t229-2-3: an unsaved two-step provisional note names no button the notice does not show", async () => {
  protocol.value = 2;
  mocks.continueApproval.mockReset();
  mocks.listClients.mockResolvedValue([wideRow]);
  const memory: PendingApproval = {
    ...provisionalCopy,
    shown: { permissions: { signKinds: [], crypto: [] }, connectionSeq: 0, narrowedAt },
  };
  const failure = new ProvisionalUnknown(memory, false);
  mocks.revokeRange.mockRejectedValueOnce(
    new NarrowedOnly(failure, client, narrowedAt, "unconfirmed", memory),
  );
  mocks.continueApproval.mockRejectedValue(failure);
  mocks.reapprovalOutcome.mockResolvedValue("unconfirmed");
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  const note = await screen.findByTestId("unsaved");
  expect(note.textContent).toContain(UNSAVED_TEXT);
  expect(missingButtons(note.textContent, screen.getByTestId("narrowing"))).toEqual([]);
});

// ───── 差し戻し 3（t229-3）: 取り消しが未確認の段階へ進んでも、保存の状況の注意を出し続ける（L73） ─────

const CLOSE_WARNING = /ページを閉じると続けられない/u;

test("t229-3-1: a single-step unsaved provisional record that moves on to an unconfirmed cancel keeps the note that closing the page may lose it, until the stop is verified", async () => {
  mocks.continueApproval.mockReset();
  mocks.listClients.mockResolvedValue([row(true)]);
  mocks.approveClient.mockRejectedValueOnce(new ProvisionalUnknown(provisionalCopy, false));
  // 自動の再開: ログは読めるようになり、開始の要求は conflict。取り消しも写しの保存も、まだ書けない。
  const cancel: PendingApproval = { ...provisionalCopy, stage: "cancel", cancelReason: "conflict" };
  mocks.continueApproval.mockRejectedValue(new CancelPending(cancel, "conflict", false));
  mocks.reapprovalOutcome.mockImplementation((_settings, _op, cause) =>
    Promise.resolve(outcomeOf(cause)),
  );
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "ブロックを解除する" }));
  await user.click(screen.getByRole("button", { name: "解除して承認する" }));
  await waitFor(() => {
    expect(screen.getByTestId("earlier-narrowing").dataset["phase"]).toBe("cancelling");
  });
  const notice = screen.getByTestId("earlier-narrowing");
  expect(within(notice).getByRole("button", { name: "取り消しを続ける" })).toBeTruthy();
  expect(notice.textContent).toMatch(CLOSE_WARNING);
  // 取り消しをログで確かめて止まった: 結果が決まったので、注意は消える。
  mocks.continueApproval.mockRejectedValue(new ApprovalStopped(cancel.operationId));
  await user.click(within(notice).getByRole("button", { name: "取り消しを続ける" }));
  await waitFor(() => {
    expect(screen.getByTestId("earlier-narrowing").dataset["phase"]).toBe("stopped");
  });
  expect(screen.getByTestId("earlier-narrowing").textContent).not.toMatch(CLOSE_WARNING);
});

test("t229-3-2: a two-step unsaved provisional re-approval that moves on to an unconfirmed cancel keeps the note, too", async () => {
  protocol.value = 2;
  mocks.continueApproval.mockReset();
  mocks.listClients.mockResolvedValue([wideRow]);
  const memory: PendingApproval = {
    ...provisionalCopy,
    shown: { permissions: { signKinds: [], crypto: [] }, connectionSeq: 0, narrowedAt },
  };
  mocks.revokeRange.mockRejectedValueOnce(
    new NarrowedOnly(
      new ProvisionalUnknown(memory, false),
      client,
      narrowedAt,
      "unconfirmed",
      memory,
    ),
  );
  const cancel: PendingApproval = { ...memory, stage: "cancel", cancelReason: "conflict" };
  mocks.continueApproval.mockRejectedValue(new CancelPending(cancel, "conflict", false));
  mocks.reapprovalOutcome.mockImplementation((_settings, _op, cause) =>
    Promise.resolve(outcomeOf(cause)),
  );
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  await waitFor(() => {
    expect(phase()).toBe("cancelling");
  });
  expect(
    within(screen.getByTestId("narrowing")).getByRole("button", { name: "取り消しを続ける" }),
  ).toBeTruthy();
  expect(narrowingText()).toMatch(CLOSE_WARNING);
});

// ───── PR-3（I3b-2t）: 単段の操作の画面の文とメモリの写し（設計 5.1.1 の 3.、L73） ─────

const { SingleUnsettled } = await vi.importActual<typeof ClientPermissions>(
  "../../lib/ui/client-permissions.ts",
);
// 単段の操作（block の解除）の手元の写し。2 段の縮小の narrowedAt を持たない。
const single: PendingApproval = {
  ...mine,
  kind: "unblock",
  permissions: { methods: [], kinds: [] },
  operationId: "single",
};
const { shown: _narrowing, ...singleBase } = single;
const singleCancel: PendingApproval = { ...singleBase, stage: "cancel", cancelReason: "conflict" };
const singleHttp: PendingApproval = { ...singleBase, stage: "http" };
const singleProvisional: PendingApproval = {
  ...singleBase,
  stage: "provisional",
  sentHead: { seq: 42, hash: "00".repeat(32) },
};
const LIST_RESUME = /「一覧を更新する」で(?:取り消しを)?続け/u;

async function unblockOnce(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(await screen.findByRole("button", { name: "ブロックを解除する" }));
  await user.click(screen.getByRole("button", { name: "解除して承認する" }));
}

test.each([
  [false, "この端末に保存できなかったため、ページを閉じると続けられません。"],
  [undefined, "この端末の保存を確かめられないため、ページを閉じると続けられないことがあります。"],
] as const)(
  "PR-3 (PR-1 gate low 3, PR-2 gate low 1): a single-step cancel whose copy is not known to be saved (saved: %s) is never told to continue from the list; its own notice says so and goes on cancelling from the memory copy",
  async (stored, text) => {
    mocks.continueApproval.mockReset();
    mocks.listClients.mockResolvedValue([row(true)]);
    // conflict のあと、取り消しの追記は確かめられず、cancel の写しも保存に書けない（または保存を読めない）。
    mocks.approveClient.mockRejectedValueOnce(
      new CancelPending(singleCancel, "conflict", false, undefined, stored),
    );
    mocks.continueApproval.mockImplementation((_settings, op) =>
      Promise.reject(new CancelPending(op, "conflict", false, undefined, stored)),
    );
    mocks.reapprovalOutcome.mockImplementation((_settings, _op, cause) =>
      Promise.resolve(outcomeOf(cause)),
    );
    render(Page);
    const user = userEvent.setup();
    await unblockOnce(user);
    const notice = await screen.findByTestId("earlier-narrowing");
    await waitFor(() => {
      expect(notice.dataset["phase"]).toBe("cancelling");
    });
    expect(notice.textContent).toContain(
      "この開始の要求は受け付けられませんでした。取り消しが確定したか、まだ確認できていません。",
    );
    expect(notice.textContent).toContain(text);
    // 保存を確かめていないので、一覧の更新で続くとは、どこにも言わない（再開は保存しか読まない）。
    expect(document.body.textContent).not.toMatch(LIST_RESUME);
    expect(document.body.textContent).not.toMatch(/止まりました|付与されません/u);
    expect(document.querySelector("p.error")).toBeNull();
    // 今続ける手段: このページのメモリの cancel の写しで取り消しを続け、R1 を確かめてから止まったと言う。
    mocks.continueApproval.mockClear();
    mocks.continueApproval.mockRejectedValueOnce(new ApprovalStopped(singleCancel.operationId));
    await user.click(within(notice).getByRole("button", { name: "取り消しを続ける" }));
    await waitFor(() => {
      expect(screen.getByTestId("earlier-narrowing").dataset["phase"]).toBe("stopped");
    });
    expect(mocks.continueApproval).toHaveBeenCalledWith(expect.anything(), singleCancel);
    expect(screen.getByTestId("earlier-narrowing").textContent).toContain(
      "この操作は止まりました（この操作で許可は付与されません）",
    );
    expect(screen.getByTestId("earlier-narrowing").textContent).not.toMatch(
      /ページを閉じると続けられない/u,
    );
  },
);

test("PR-3: a single-step approval that fails after its provisional record with a copy held only in memory gets its own notice and is continued from that copy", async () => {
  mocks.continueApproval.mockReset();
  mocks.listClients.mockResolvedValue([row(true)]);
  // 仮記録は書いた（手元の操作を受け取る）。開始の要求の結果が分からず、写しは保存に書けなかった。
  mocks.approveClient.mockImplementationOnce((...args) => {
    args[6]?.(singleHttp);
    return Promise.reject(new ApiFailure("network"));
  });
  mocks.reapprovalOutcome.mockResolvedValue("unconfirmed");
  mocks.copySaved.mockReturnValue(false);
  // 操作のあとの自動の再開でも、まだ届かない。
  mocks.continueApproval.mockRejectedValueOnce(new ApiFailure("network"));
  render(Page);
  const user = userEvent.setup();
  await unblockOnce(user);
  const notice = await screen.findByTestId("earlier-narrowing");
  await waitFor(() => {
    expect(notice.dataset["phase"]).toBe("unconfirmed");
  });
  expect(notice.textContent).toContain("この操作は、まだ確定していません");
  expect(notice.textContent).toContain(UNSAVED_TEXT);
  expect(document.body.textContent).not.toMatch(LIST_RESUME);
  // 自動の再開も、保存ではなくメモリの写しで続けた。
  expect(mocks.continueApproval).toHaveBeenCalledWith(expect.anything(), singleHttp);
  // 「この操作を続ける」: メモリの写しで続けて確定した。
  mocks.continueApproval.mockResolvedValueOnce(null);
  await user.click(within(notice).getByRole("button", { name: "この操作を続ける" }));
  await waitFor(() => {
    expect(screen.getByTestId("earlier-narrowing").dataset["phase"]).toBe("reapproved");
  });
  expect(mocks.continueApproval).toHaveBeenLastCalledWith(expect.anything(), singleHttp);
  expect(screen.getByTestId("earlier-narrowing").textContent).toContain("この操作は確定しました");
  expect(screen.queryByText(new RegExp(UNSAVED_TEXT, "u"))).toBeNull();
});

test("PR-3: a kind ON (API 2) held after its provisional record is told by its own notice, and a saved copy says it continues from the list", async () => {
  protocol.value = 2;
  mocks.continueApproval.mockReset();
  mocks.listClients.mockResolvedValue([sharedRow]);
  const on: PendingApproval = { ...singleHttp, kind: "reauthorize" };
  mocks.setSignKind.mockRejectedValueOnce(
    new SingleUnsettled(new ApiFailure("network"), client, "paused", on, true),
  );
  mocks.continueApproval.mockRejectedValue(new ApiFailure("network"));
  mocks.reapprovalOutcome.mockResolvedValue("paused");
  // 写しは保存にある（照合のあとの読み直しでも、ある）。
  mocks.copySaved.mockReturnValue(true);
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  await user.click(screen.getByRole("switch", { name: /kind 6 /u }));
  const notice = await screen.findByTestId("earlier-narrowing");
  await waitFor(() => {
    expect(notice.dataset["phase"]).toBe("paused");
  });
  expect(notice.textContent).toContain("この操作は、まだ確定していません");
  expect(notice.textContent).toContain(SAVED_TEXT);
  expect(notice.textContent).not.toMatch(/ページを閉じると続けられない/u);
  expect(within(notice).getByRole("button", { name: "この操作を続ける" })).toBeTruthy();
  expect(document.querySelector("p.error")).toBeNull();
});

test.each([
  [
    "provisional",
    () => new ProvisionalUnknown(singleProvisional, undefined),
    "unconfirmed",
    "この操作を続ける",
    SAVE_UNKNOWN_TEXT,
  ],
  [
    "cancel",
    () => new CancelPending(singleCancel, "conflict", false, undefined, false),
    "cancelling",
    "取り消しを続ける",
    UNSAVED_TEXT,
  ],
] as const)(
  "PR-3 (t226 uncertainty): a saved single-step %s copy whose resume cannot verify the storage gets its own notice with a way to continue now, not only a page-wide note",
  async (_stage, failure, expected, button, text) => {
    mocks.continueApproval.mockReset();
    mocks.listClients.mockResolvedValue([row(true)]);
    const cause = failure();
    mocks.resumeApprovals.mockImplementation((_settings, settled) => {
      settled?.(cause.op, cause);
      return Promise.reject(cause);
    });
    mocks.continueApproval.mockRejectedValue(cause);
    mocks.reapprovalOutcome.mockResolvedValue(expected);
    render(Page);
    const notice = await screen.findByTestId("earlier-narrowing");
    await waitFor(() => {
      expect(notice.dataset["phase"]).toBe(expected);
      expect(notice.textContent).toContain(text);
    });
    expect(within(notice).getByRole("button", { name: button })).toBeTruthy();
    expect(screen.queryByText(/中断していた承認を完了できませんでした/u)).toBeNull();
    expect(document.body.textContent).not.toMatch(LIST_RESUME);
  },
);

test("PR-3: a two-step cancel copy that could not be saved says closing the page loses it, under the notice's own button", async () => {
  protocol.value = 2;
  mocks.continueApproval.mockReset();
  mocks.listClients.mockResolvedValue([wideRow]);
  const failure = new CancelPending(cancelCopy, "conflict", false, undefined, false);
  mocks.revokeRange.mockRejectedValueOnce(
    new NarrowedOnly(failure, client, narrowedAt, "cancelling", cancelCopy),
  );
  mocks.continueApproval.mockRejectedValue(failure);
  mocks.reapprovalOutcome.mockImplementation((_settings, _op, cause) =>
    Promise.resolve(outcomeOf(cause)),
  );
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  await waitFor(() => {
    expect(phase()).toBe("cancelling");
  });
  const note = await screen.findByTestId("unsaved");
  expect(note.textContent).toContain(UNSAVED_TEXT);
  expect(missingButtons(note.textContent, screen.getByTestId("narrowing"))).toEqual([]);
  expect(
    within(screen.getByTestId("narrowing")).getByRole("button", { name: "取り消しを続ける" }),
  ).toBeTruthy();
});

test("PR-3 (PR-2 nit): a copy of a newer version is said to be saved by the newer page, not started there", async () => {
  mocks.newerOperations.mockReturnValue(["op"]);
  render(Page);
  const text = (await screen.findByTestId("newer-copies")).textContent;
  expect(text).toContain("新しい版のページが保存した操作です");
  expect(text).not.toContain("始めた");
  expect(text).toContain("新しい版のページで続けてください");
});

test("PR-3: a provisional copy whose strict successor this device cannot read is cleaned up only when the user asks; the permissions are not changed", async () => {
  mocks.continueApproval.mockReset();
  mocks.listClients.mockResolvedValue([row(true)]);
  // 仮記録の追記の結果が分からない。head は sentHead より先にあるが、厳密な後続を、この端末のログで読めない。
  const stuck = new ProvisionalUnknown(singleProvisional, true, undefined, true);
  mocks.approveClient.mockRejectedValueOnce(stuck);
  mocks.continueApproval.mockRejectedValue(stuck);
  mocks.reapprovalOutcome.mockResolvedValue("unconfirmed");
  render(Page);
  const user = userEvent.setup();
  await unblockOnce(user);
  const notice = await screen.findByTestId("earlier-narrowing");
  await waitFor(() => {
    expect(within(notice).getByRole("button", { name: "この記録を片付ける" })).toBeTruthy();
  });
  expect(notice.textContent).toContain("片付けても、許可は変わりません");
  // 照合がまだ片付けを許さない（後続を読めるようになった、など）: 写しは残し、同じ通知のまま。
  await waitForListIdle();
  mocks.discardUnverifiable.mockResolvedValueOnce(false);
  await user.click(within(notice).getByRole("button", { name: "この記録を片付ける" }));
  await waitFor(() => {
    expect(mocks.discardUnverifiable).toHaveBeenCalledWith(expect.anything(), singleProvisional);
  });
  expect(screen.getByTestId("earlier-narrowing").dataset["phase"]).toBe("unconfirmed");
  // 片付けた: 結果は確かめられない、とだけ言う（止まった・確定したとは言わない）。
  await waitForListIdle();
  mocks.discardUnverifiable.mockResolvedValueOnce(true);
  await user.click(
    within(screen.getByTestId("earlier-narrowing")).getByRole("button", {
      name: "この記録を片付ける",
    }),
  );
  await waitFor(() => {
    expect(screen.getByTestId("earlier-narrowing").dataset["phase"]).toBe("unknown");
  });
  expect(screen.getByTestId("earlier-narrowing").textContent).toContain(
    "この操作の結果を確かめられません。今の許可は一覧で確かめてください。",
  );
  expect(screen.getByTestId("earlier-narrowing").textContent).not.toMatch(
    /止まりました|確定しました/u,
  );
  expect(screen.queryByRole("button", { name: "この記録を片付ける" })).toBeNull();
  expect(screen.queryByRole("button", { name: "この操作を続ける" })).toBeNull();
});

test("PR-3: a provisional copy whose successor may still be read is never offered a clean-up", async () => {
  mocks.continueApproval.mockReset();
  mocks.listClients.mockResolvedValue([row(true)]);
  mocks.approveClient.mockRejectedValueOnce(new ProvisionalUnknown(singleProvisional, true));
  mocks.continueApproval.mockRejectedValue(new ProvisionalUnknown(singleProvisional, true));
  mocks.reapprovalOutcome.mockResolvedValue("unconfirmed");
  render(Page);
  const user = userEvent.setup();
  await unblockOnce(user);
  const plain = await screen.findByTestId("earlier-narrowing");
  await waitFor(() => {
    expect(within(plain).getByRole("button", { name: "この操作を続ける" })).toBeTruthy();
  });
  expect(within(plain).queryByRole("button", { name: "この記録を片付ける" })).toBeNull();
});

// ───── 差し戻し 1（t236）: 片付けは承認を進めない・単段の保存の状況の評価し直し・保存から再開した単段の通知 ─────

test("t236-1: when the clean-up is declined, the page neither resumes nor continues any approval; it keeps the copy and says it was not cleaned up", async () => {
  mocks.continueApproval.mockReset();
  mocks.listClients.mockResolvedValue([row(true)]);
  const stuck = new ProvisionalUnknown(singleProvisional, true, undefined, true);
  mocks.approveClient.mockRejectedValueOnce(stuck);
  mocks.continueApproval.mockRejectedValue(stuck);
  mocks.reapprovalOutcome.mockResolvedValue("unconfirmed");
  render(Page);
  const user = userEvent.setup();
  await unblockOnce(user);
  const notice = await screen.findByTestId("earlier-narrowing");
  await waitFor(() => {
    expect(within(notice).getByRole("button", { name: "この記録を片付ける" })).toHaveProperty(
      "disabled",
      false,
    );
  });
  // 片付けの再確認が条件を満たさない（別の未解決の承認が残っていても、それを進めない）。
  await waitForListIdle();
  mocks.resumeApprovals.mockClear();
  mocks.continueApproval.mockClear();
  mocks.reapprovalOutcome.mockClear();
  mocks.discardUnverifiable.mockResolvedValueOnce(false);
  await user.click(within(notice).getByRole("button", { name: "この記録を片付ける" }));
  await waitFor(() => {
    expect(mocks.discardUnverifiable).toHaveBeenCalledWith(expect.anything(), singleProvisional);
  });
  // 片付けの操作が終わる（画面の busy が解ける）まで待ってから見る。
  await waitFor(() => {
    expect(
      within(screen.getByTestId("earlier-narrowing")).getByRole("button", {
        name: "この操作を続ける",
      }),
    ).toHaveProperty("disabled", false);
  });
  expect(mocks.resumeApprovals).not.toHaveBeenCalled();
  expect(mocks.continueApproval).not.toHaveBeenCalled();
  expect(screen.getByText(/この操作の記録は片付けませんでした/u)).toBeTruthy();
  expect(screen.getByTestId("earlier-narrowing").dataset["phase"]).toBe("unconfirmed");
  expect(
    within(screen.getByTestId("earlier-narrowing")).getByRole("button", {
      name: "この操作を続ける",
    }),
  ).toBeTruthy();
});

test("t236-2a: a single-step http copy first held only in memory says it is saved once a retry wrote it, even when the start fails again", async () => {
  mocks.continueApproval.mockReset();
  mocks.listClients.mockResolvedValue([row(true)]);
  mocks.approveClient.mockImplementationOnce((...args) => {
    args[6]?.(singleHttp);
    return Promise.reject(new ApiFailure("network"));
  });
  mocks.reapprovalOutcome.mockResolvedValue("unconfirmed");
  mocks.copySaved.mockReturnValue(false);
  mocks.continueApproval.mockRejectedValue(new ApiFailure("network"));
  render(Page);
  const user = userEvent.setup();
  await unblockOnce(user);
  const notice = await screen.findByTestId("earlier-narrowing");
  await waitFor(() => {
    expect(notice.textContent).toContain(UNSAVED_TEXT);
  });
  // 保存が直り、続けたときに写しを書けた（開始の要求は、まだ届かない）。
  mocks.copySaved.mockReturnValue(true);
  await user.click(within(notice).getByRole("button", { name: "この操作を続ける" }));
  await waitFor(() => {
    expect(screen.getByTestId("earlier-narrowing").textContent).toContain(SAVED_TEXT);
  });
  expect(screen.getByTestId("earlier-narrowing").textContent).not.toMatch(
    /ページを閉じると続けられない/u,
  );
  expect(screen.getByTestId("earlier-narrowing").dataset["phase"]).toBe("unconfirmed");
});

test("t236-2b: a saved single-step http copy that was lost and cannot be written back stops saying it continues from the list, and is continued from memory", async () => {
  protocol.value = 2;
  mocks.continueApproval.mockReset();
  mocks.listClients.mockResolvedValue([sharedRow]);
  const on: PendingApproval = { ...singleHttp, kind: "reauthorize" };
  mocks.setSignKind.mockRejectedValueOnce(
    new SingleUnsettled(new ApiFailure("network"), client, "paused", on, true),
  );
  mocks.copySaved.mockReturnValue(true);
  mocks.reapprovalOutcome.mockResolvedValue("paused");
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  await user.click(screen.getByRole("switch", { name: /kind 6 /u }));
  const notice = await screen.findByTestId("earlier-narrowing");
  await waitFor(() => {
    expect(notice.textContent).toContain(SAVED_TEXT);
  });
  // 別のタブが保存の写しを消し、この端末は書き戻せない。
  mocks.copySaved.mockReturnValue(false);
  mocks.continueApproval.mockClear();
  mocks.continueApproval.mockRejectedValue(new ApiFailure("network"));
  await user.click(within(notice).getByRole("button", { name: "この操作を続ける" }));
  await waitFor(() => {
    expect(mocks.continueApproval).toHaveBeenCalledWith(expect.anything(), on);
  });
  await waitFor(() => {
    expect(screen.getByTestId("earlier-narrowing").textContent).toContain(UNSAVED_TEXT);
  });
  expect(screen.getByTestId("earlier-narrowing").textContent).not.toContain(SAVED_TEXT);
});

test.each([
  [new ApiFailure("storage_failed"), undefined, SAVE_UNKNOWN_TEXT],
  [new ApiFailure("network"), true, SAVED_TEXT],
] as const)(
  "t236-3: a saved single-step http copy whose resume fails with %s keeps its own notice, its memory copy and a way to continue",
  async (cause, stored, text) => {
    mocks.continueApproval.mockReset();
    mocks.listClients.mockResolvedValue([row(true)]);
    mocks.resumeApprovals.mockImplementation((_settings, settled) => {
      settled?.(singleHttp, cause);
      return Promise.reject(cause);
    });
    mocks.copySaved.mockReturnValue(stored);
    mocks.reapprovalOutcome.mockResolvedValue("unconfirmed");
    mocks.continueApproval.mockRejectedValue(cause);
    render(Page);
    const notice = await screen.findByTestId("earlier-narrowing");
    await waitFor(() => {
      expect(notice.textContent).toContain(text);
    });
    expect(notice.dataset["phase"]).toBe("unconfirmed");
    expect(screen.queryByText(/中断していた承認を完了できませんでした/u)).toBeNull();
    const user = userEvent.setup();
    mocks.continueApproval.mockClear();
    mocks.copySaved.mockReturnValue(false);
    mocks.resumeApprovals.mockResolvedValue(0);
    await user.click(within(notice).getByRole("button", { name: "この操作を続ける" }));
    await waitFor(() => {
      expect(mocks.continueApproval).toHaveBeenCalledWith(expect.anything(), singleHttp);
    });
  },
);

// ───── UI-S6b: 接続アプリの詳細のシート（docs/ui-s6-plan.md 4.2 の足し） ─────
// jsdom では `goto` が動かない（シートは開けるが、閉じる確定まで進まない）。閉じる・開き直すの往復と、確かめの窓の
// 閉じ方は、Playwright（`e2e/sheet-clients*.spec.ts`）で確かめる。ここでは、置き場所・門・起点・操作の確かめを見る。

const other = "cd".repeat(32);
const otherSingle: PendingApproval = { ...singleBase, client: other, operationId: "other-single" };
const mineSingle: PendingApproval = { ...singleBase, operationId: "mine-single" };
/** 2 段の縮小（`mine`）は承認し直しの待ち、単段の操作は、その失敗の様子。 */
function mixedOutcome(
  _settings: unknown,
  op: unknown,
  cause?: unknown,
): Promise<ClientReapproval.ReapprovalState> {
  return Promise.resolve(cause === undefined || op === mine ? "paused" : outcomeOf(cause));
}
const listTop = () => within(screen.getByRole("main"));

test("UI-S6b 4.2 の 2: 複数の操作の通知は、シートを開くとそのアプリの分だけシートへ、ほかは一覧の上に。数は操作の数と同じで、カードには無い", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([emptiedRow, { ...row(false), client: other }]);
  saved("provisional");
  // 起動の再開: このアプリの 2 段の縮小（保存）と単段の取り消しの途中、ほかのアプリの単段の取り消しの途中。
  mocks.resumeApprovals.mockImplementation((_settings, settled) => {
    const failure = new ApiFailure("unavailable");
    settled?.(mine, failure);
    settled?.(mineSingle, new CancelPending({ ...mineSingle, stage: "cancel" }, "conflict", false));
    settled?.(
      otherSingle,
      new CancelPending({ ...otherSingle, stage: "cancel" }, "conflict", false),
    );
    return Promise.reject(failure);
  });
  mocks.continueApproval.mockImplementation((_settings, op) =>
    Promise.reject(new CancelPending(op, "conflict", false)),
  );
  mocks.reapprovalOutcome.mockImplementation(mixedOutcome);
  render(Page);
  await waitFor(() => {
    expect(screen.getAllByTestId("earlier-narrowing")).toHaveLength(2);
  });
  expect(screen.getAllByTestId("narrowing")).toHaveLength(1);
  // 閉じている間: すべて一覧の上に一つずつ。カードの中には無い。
  for (const card of screen.getAllByRole("listitem").filter((item) => item.matches("li.app-card")))
    expect(within(card).queryByTestId(/narrowing/u)).toBeNull();
  const user = userEvent.setup();
  await waitFor(() => {
    expect(refreshButton().disabled).toBe(false);
  });
  const [mineOpen] = screen.getAllByRole("button", { name: "権限" });
  await user.click(required(mineOpen, "this app's 権限 button"));
  const inSheet = sheet();
  expect(inSheet.getAllByTestId("narrowing")).toHaveLength(1);
  expect(inSheet.getAllByTestId("earlier-narrowing")).toHaveLength(1);
  expect(inSheet.getByTestId("earlier-narrowing").dataset["client"]).toBe(client);
  expect(listTop().queryAllByTestId("narrowing")).toHaveLength(0);
  expect(listTop().getAllByTestId("earlier-narrowing")).toHaveLength(1);
  expect(listTop().getByTestId("earlier-narrowing").dataset["client"]).toBe(other);
  // シートの中の 2 段の縮小の通知は、鍵の前置きを持たない（今のカードの中と同じ）。
  expect(inSheet.getByTestId("narrowing").textContent).not.toContain(client.slice(0, 8));
});

test("UI-S6b 4.2 の 4: ルートの部品を作り直すと、メモリだけの写しの通知は出ない", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([sharedRow]);
  const on: PendingApproval = { ...singleHttp, kind: "reauthorize" };
  mocks.setSignKind.mockRejectedValueOnce(
    new SingleUnsettled(new ApiFailure("network"), client, "unconfirmed", on, false),
  );
  mocks.reapprovalOutcome.mockResolvedValue("unconfirmed");
  mocks.continueApproval.mockRejectedValue(new ApiFailure("network"));
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  await user.click(screen.getByRole("switch", { name: /kind 6 /u }));
  expect((await screen.findByTestId("earlier-narrowing")).textContent).toContain(UNSAVED_TEXT);
  cleanup();
  render(Page);
  await screen.findByRole("button", { name: "権限" });
  await waitFor(() => {
    expect(refreshButton().disabled).toBe(false);
  });
  expect(screen.queryByTestId("earlier-narrowing")).toBeNull();
});

test("UI-S6b 4.2 の 5: 一覧の更新（前面に戻る）の間は、送信中の印（G-send）を立てない。シートの「×」はそのまま", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  const pending = Promise.withResolvers<number>();
  mocks.resumeApprovals.mockReturnValueOnce(pending.promise);
  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => {
    expect(refreshButton().disabled).toBe(true);
  });
  expect(sheet().getByRole("button", { name: "閉じる" })).toBeTruthy();
  expect(sheet().queryByRole("button", { name: "閉じる…" })).toBeNull();
  await user.click(sheet().getByRole("button", { name: "閉じる" }));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  pending.resolve(0);
  visibility.mockRestore();
});

test("UI-S6b 4.2 の 8: 前の部品の操作を保留したまま作り直す → 同じ操作は送らず一行。保留を解く → 古い一覧 → 「一覧を更新する」の後は送れる", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([sharedRow]);
  const first = Promise.withResolvers<void>();
  mocks.restrictClient.mockReturnValueOnce(first.promise).mockResolvedValue();
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  await user.click(sheet().getByRole("button", { name: "すべての許可を取り消す" }));
  await waitFor(() => {
    expect(mocks.restrictClient).toHaveBeenCalledTimes(1);
  });
  // 同じ文書の中でルートの部品を作り直す（別のルートへ移って戻るのと同じ）。
  cleanup();
  render(Page);
  await user.click(await screen.findByRole("button", { name: "権限" }));
  await waitFor(() => {
    expect(refreshButton().disabled).toBe(false);
  });
  const lists = mocks.listClients.mock.calls.length;
  await user.click(sheet().getByRole("button", { name: "すべての許可を取り消す" }));
  expect(
    await sheet().findByText(
      "このアプリへの前の操作を、この画面でまだ送っています。終わるまで待ってください。",
    ),
  ).toBeTruthy();
  expect(mocks.restrictClient).toHaveBeenCalledTimes(1);
  // 門は一覧を取得しない。
  expect(mocks.listClients.mock.calls.length).toBe(lists);
  first.resolve();
  await waitFor(() => {
    expect(mocks.listClients.mock.calls.length).toBeGreaterThan(lists);
  });
  await waitFor(() => {
    expect(refreshButton().disabled).toBe(false);
  });
  await user.click(sheet().getByRole("button", { name: "すべての許可を取り消す" }));
  expect(
    await sheet().findByText(/表示している一覧が古いため、操作を始めませんでした/u),
  ).toBeTruthy();
  expect(mocks.restrictClient).toHaveBeenCalledTimes(1);
  await user.click(refreshButton());
  await waitFor(() => {
    expect(refreshButton().disabled).toBe(false);
  });
  await user.click(sheet().getByRole("button", { name: "すべての許可を取り消す" }));
  await waitFor(() => {
    expect(mocks.restrictClient).toHaveBeenCalledTimes(2);
  });
});

test("UI-S6b 4.2 の 8: 結果不明の印がある対象は「前の操作の結果をまだ確かめられていません。」と「確かめる」。新しい ID を送らない", async () => {
  const { indexedDbMarks } = await import("../../lib/ui/client-once.ts");
  await indexedDbMarks.put({
    key: `${"aa".repeat(32)}:${client}:lost`,
    accountId: "aa".repeat(32),
    client,
    operationId: "lost",
    decision: { kind: "restrict", client, effect: { kind: "block" }, operationId: "lost" },
    attempts: [{ seq: 9, hash: "09".repeat(32) }],
  });
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  expect(await sheet().findByText("前の操作の結果をまだ確かめられていません。")).toBeTruthy();
  expect(sheet().getByRole("button", { name: "確かめる" })).toBeTruthy();
  await waitFor(() => {
    expect(refreshButton().disabled).toBe(false);
  });
  await user.click(sheet().getByRole("button", { name: "すべての許可を取り消す" }));
  await waitForListIdle();
  await user.click(sheet().getByRole("button", { name: "ブロックする" }));
  await confirmIn(user, "このアプリをブロックしますか？", "ブロックする");
  await waitFor(() => {
    expect(refreshButton().disabled).toBe(false);
  });
  expect(mocks.restrictClient).not.toHaveBeenCalled();
});

test("UI-S6b 4.2 の 9: A のシートの「承認し直しを続ける」が B の操作も確定させても、A のシートには A の通知だけ。B の通知と集計の文は一覧の上", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([emptiedRow, { ...row(false), client: other }]);
  saved("provisional");
  const lost = new ApiFailure("unavailable");
  mocks.resumeApprovals.mockImplementation((_settings, settled) => {
    settled?.(mine, lost);
    settled?.(otherSingle, new ProvisionalUnknown({ ...otherSingle, stage: "provisional" }, true));
    return Promise.reject(lost);
  });
  mocks.continueApproval.mockRejectedValue(lost);
  render(Page);
  const user = userEvent.setup();
  await waitFor(() => {
    expect(phase()).toBe("paused");
  });
  await waitFor(() => {
    expect(refreshButton().disabled).toBe(false);
  });
  const [mineOpen] = screen.getAllByRole("button", { name: "権限" });
  await user.click(required(mineOpen, "this app's 権限 button"));
  // 再開は、保存とメモリのすべての操作を続ける: A・B と、どの通知にも結び付かない操作が一つ確定する。
  const unrelated: PendingApproval = {
    ...singleHttp,
    client: "ef".repeat(32),
    operationId: "unrelated",
  };
  mocks.resumeApprovals.mockImplementation((_settings, settled) => {
    settled?.(mine);
    settled?.(otherSingle);
    settled?.(unrelated);
    return Promise.resolve(3);
  });
  saved("none");
  await user.click(sheet().getByRole("button", { name: "承認し直しを続ける" }));
  await waitFor(() => {
    expect(sheet().getByTestId("narrowing").dataset["phase"]).toBe("reapproved");
  });
  expect(sheet().queryByText("中断していた承認を完了しました。")).toBeNull();
  expect(sheet().queryByTestId("earlier-narrowing")).toBeNull();
  expect(listTop().getByText("中断していた承認を完了しました。")).toBeTruthy();
  expect(listTop().getByTestId("earlier-narrowing").dataset["client"]).toBe(other);
  expect(listTop().getByTestId("earlier-narrowing").textContent).toContain(
    "この操作は確定しました。",
  );
});

test("UI-S6b 4.2 の 10: 未確定（G-pending）の間も、ブロック・切断の確かめの窓は開き、確定でそれぞれ一回だけ送る", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([wideRow]);
  mocks.revokeRange.mockRejectedValueOnce(
    new NarrowedOnly(new ApiFailure("unavailable"), client, narrowedAt, "paused", mine),
  );
  saved("provisional");
  mocks.continueApproval.mockRejectedValue(new ApiFailure("unavailable"));
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  await waitFor(() => {
    expect(phase()).toBe("paused");
  });
  await waitFor(() => {
    expect(refreshButton().disabled).toBe(false);
  });
  // シートの「×」は「閉じる…」（未確定のガード）。
  expect(sheet().getByRole("button", { name: "閉じる…" })).toBeTruthy();
  await user.click(sheet().getByRole("button", { name: "ブロックする" }));
  await confirmIn(user, "このアプリをブロックしますか？", "ブロックする");
  await waitFor(() => {
    expect(mocks.restrictClient).toHaveBeenCalledTimes(1);
  });
  await waitFor(() => {
    expect(refreshButton().disabled).toBe(false);
  });
  await user.click(sheet().getByRole("button", { name: "切断" }));
  await confirmIn(user, "このアプリを切断しますか？", "切断する");
  await waitFor(() => {
    expect(mocks.logoutClient).toHaveBeenCalledTimes(1);
  });
  expect(mocks.restrictClient).toHaveBeenCalledTimes(1);
});

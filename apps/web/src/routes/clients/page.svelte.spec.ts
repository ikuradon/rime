/* oxlint-disable eslint/max-lines -- one page: list states, logout, legacy and shared permission panels */
import { cleanup, render, screen, waitFor, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { ApiFailure } from "../../lib/api/error.ts";
import { LogoutStopped, type LogoutResumeResult } from "../../lib/ui/client-logout.ts";
import type * as ClientPermissions from "../../lib/ui/client-permissions.ts";
import type { PendingApproval } from "../../lib/ui/client-pending.ts";
import type * as ClientReapproval from "../../lib/ui/client-reapproval.ts";
import { required } from "../../lib/ui/flow-support.ts";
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
  resumeLogouts: vi.fn<() => Promise<LogoutResumeResult[]>>(),
  logoutClient: vi.fn<(s: unknown, row: unknown) => Promise<void>>(),
  restrictClient: vi.fn<(s: unknown, c: string, e: string, g: number) => Promise<void>>(),
  approveClient:
    vi.fn<
      (s: unknown, c: string, k: string, p: { methods: string[] }, g: number) => Promise<void>
    >(),
  setSignKind: vi.fn<(s: unknown, row: unknown, kind: number, on: boolean) => Promise<void>>(),
  revokeScope: vi.fn<(s: unknown, c: string, scope: unknown) => Promise<void>>(),
  saveGrant: vi.fn<(s: unknown, row: unknown, next: unknown) => Promise<string>>(),
  revokeRange: vi.fn<(s: unknown, row: unknown, range: unknown) => Promise<string>>(),
}));

const protocol = vi.hoisted(() => ({ value: 1 as 1 | 2 }));
vi.mock("../../lib/ui/app.svelte.ts", () => ({
  app: {
    phase: "ready",
    account: {
      api: {
        get protocol() {
          return protocol.value;
        },
        now: () => 1_800_000_000,
      },
      log: {},
      accountId: "aa".repeat(32),
      identity: { signer: { groupKey: "cc".repeat(32) }, user: { groupKey: "ee".repeat(32) } },
    },
  },
}));
vi.mock("../../lib/ui/clients.ts", async (original) => ({
  ...mocks,
  ApprovalUnconfirmed: (
    await vi.importActual<typeof ClientReapproval>("../../lib/ui/client-reapproval.ts")
  ).ApprovalUnconfirmed,
  // 実物のクラス（まだ受理されていない失敗）。ApiFailure と同じ形の構築子。
  ApprovalPending: (await original<{ ApprovalPending: typeof ApiFailure }>()).ApprovalPending,
}));
vi.mock("../../lib/ui/client-permissions.ts", async (original) => ({
  ...(await original<typeof ClientPermissions>()),
  setSignKind: mocks.setSignKind,
  revokeScope: mocks.revokeScope,
  saveGrant: mocks.saveGrant,
  revokeRange: mocks.revokeRange,
}));
const { ApprovalUnconfirmed, CancelPending } = await vi.importActual<typeof ClientReapproval>(
  "../../lib/ui/client-reapproval.ts",
);
const { NarrowedOnly, RevokeUnsettled } = await vi.importActual<typeof ClientPermissions>(
  "../../lib/ui/client-permissions.ts",
);

const { default: Page } = await import("./+page.svelte");

const row = (blocked: boolean) => ({
  client,
  connected: !blocked,
  blocked,
  permissions: blocked
    ? { methods: [], kinds: [] }
    : { methods: ["get_public_key", "sign_event"], kinds: [{ from: 1, to: 1 }] },
  session: { generation: 3, state: blocked ? "blocked" : "known" },
});

beforeEach(() => {
  protocol.value = 1;
  mocks.resumeApprovals.mockResolvedValue(0);
  mocks.resumeLogouts.mockResolvedValue([]);
  mocks.listClients.mockResolvedValue([row(false)]);
  saved("none");
  mocks.saveGrant.mockResolvedValue("widened");
  mocks.revokeRange.mockResolvedValue("reapproved");
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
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
  await user.click(screen.getByRole("button", { name: "ブロックする" }));
  await waitFor(() => {
    expect(mocks.restrictClient).toHaveBeenCalledWith(expect.anything(), client, "block", 3);
  });
  mocks.listClients.mockResolvedValue([row(true)]);
  await user.click(screen.getByRole("button", { name: "一覧を更新する" }));
  expect(await screen.findByText("ブロック中")).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "ブロックを解除する" }));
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
  await user.click(await screen.findByRole("button", { name: "切断" }));
  await user.click(screen.getByRole("button", { name: "切断する" }));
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
  await user.click(await screen.findByRole("button", { name: "切断" }));
  await user.click(screen.getByRole("button", { name: "切断する" }));
  expect(screen.getByText("ログアウト中")).toBeTruthy();
  expect(screen.queryByText("ログアウト済み")).toBeNull();
  expect(screen.queryByText("ログアウトしました。")).toBeNull();

  mocks.listClients.mockResolvedValue([{ ...row(false), connected: false, logoutPending: true }]);
  action.reject(new ApiFailure("network"));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "ログアウトを完了できませんでした",
  );
  const retry = await screen.findByRole("button", { name: "切断を再試行する" });
  expect(screen.queryByText("ログアウト済み")).toBeNull();
  mocks.listClients.mockResolvedValue([
    { ...row(false), connected: false, session: { generation: 4, state: "logged_out" } },
  ]);
  await user.click(retry);
  expect(await screen.findByText("ログアウト済み")).toBeTruthy();
  expect(screen.getByText("ログアウトしました。")).toBeTruthy();
});

test("a server-known row with no log permission is shown as needing re-approval and can still be logged out", async () => {
  mocks.listClients.mockResolvedValue([{ ...row(false), connected: false }]);
  mocks.logoutClient.mockResolvedValueOnce();
  render(Page);
  expect(await screen.findByText("再承認が必要")).toBeTruthy();
  expect(screen.getByText(/署名はしません/u)).toBeTruthy();
  expect(screen.queryByText("ログアウト済み")).toBeNull();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "切断" }));
  await user.click(screen.getByRole("button", { name: "切断する" }));
  expect(mocks.logoutClient).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({ client, connected: false }),
  );
});

const refreshButton = () =>
  screen.getByRole<HTMLButtonElement>("button", { name: "一覧を更新する" });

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
  await screen.findAllByRole("button", { name: "切断を再試行する" });
  await waitFor(() => {
    expect(refreshButton().disabled).toBe(false);
  });
  expect(clientCard(client).getByRole("alert").textContent).toContain("この操作は許されていません");
  expect(clientCard(other).getByRole("alert").textContent).toContain("要求を受け付けませんでした");
  expect(clientCard(other).getByRole("alert").textContent).toContain("接続アプリ側");

  document.dispatchEvent(new Event("visibilitychange"));
  await waitFor(() => {
    expect(mocks.listClients).toHaveBeenCalledTimes(2);
  });
  expect(clientCard(client).getByRole("alert").textContent).toContain("この操作は許されていません");
  expect(clientCard(other).getByRole("alert").textContent).toContain("要求を受け付けませんでした");
  expect(screen.queryByText("ログアウト中")).toBeNull();
  mocks.logoutClient.mockResolvedValueOnce();
  await userEvent
    .setup()
    .click(clientCard(client).getByRole("button", { name: "切断を再試行する" }));
  expect(mocks.logoutClient).toHaveBeenCalledTimes(1);
  expect(clientCard(client).queryByRole("alert")).toBeNull();
  expect(clientCard(other).getByRole("button", { name: "切断を再試行する" })).toBeTruthy();
});

test("an unblock form stays bound to the generation it showed and closes on a conflict", async () => {
  mocks.listClients.mockResolvedValue([row(true)]);
  mocks.approveClient.mockRejectedValueOnce(new ApiFailure("conflict", 409));
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "ブロックを解除する" }));
  // フォームを開いたあとで、別の端末が状態を進めた（一覧の取り直しで世代が変わる）。
  mocks.listClients.mockResolvedValue([
    { ...row(true), session: { generation: 9, state: "blocked" } },
  ]);
  await user.click(screen.getByRole("button", { name: "解除して承認する" }));
  await waitFor(() => {
    expect(mocks.approveClient.mock.calls[0]?.[4]).toBe(3);
  });
  expect(await screen.findByText(/別の操作と重なりました/u)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "解除して承認する" })).toBeNull();
  expect(screen.getByRole("button", { name: "ブロックを解除する" })).toBeTruthy();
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
      { method: "nip44_encrypt", peer },
      { method: "nip44_decrypt", peer: self },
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
  expect(open.getAttribute("aria-expanded")).toBe("false");
  await userEvent.setup().click(open);
  expect(open.getAttribute("aria-expanded")).toBe("true");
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
  expect(screen.getByText(/相手ごとの暗号の許可と、旧版の範囲はそのまま残ります/u)).toBeTruthy();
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
  const switches = screen.getAllByRole<HTMLInputElement>("switch");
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
    expect(mocks.approveClient).toHaveBeenCalledWith(
      expect.anything(),
      client,
      "unblock",
      expandTemplate("basic", null),
      3,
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
  expect(label(4)).toBe("同期中");
  expect(label(5)).toBe("再承認が必要");
  expect(label(6)).toBe("ログアウト中");
  expect(clientCard(key(2)).getByText(/新しい依頼も届きません/u)).toBeTruthy();
  expect(clientCard(key(3)).getByText(/アプリ側でつなぎ直してください/u)).toBeTruthy();
  // ログアウト済みは「終了した接続」に分け、署名の操作を出さない。
  const endedList = screen.getByRole("list", { name: "終了した接続の一覧" });
  expect(within(endedList).getAllByRole("listitem")).toHaveLength(1);
  expect(clientCard(key(3)).queryByRole("button", { name: "権限" })).toBeNull();
  expect(clientCard(key(3)).queryByRole("button", { name: "切断" })).toBeNull();
  expect(clientCard(key(2)).queryByRole("button", { name: "切断" })).toBeNull();
  expect(clientCard(key(6)).getByRole("button", { name: "切断を再試行する" })).toBeTruthy();
});

// ───── 切断の確認は、開いた時点の接続に固定する（5.6、R3） ─────

test("the disconnect confirmation logs out the connection that was shown when it opened", async () => {
  mocks.listClients.mockResolvedValue([{ ...row(false), connectionSeq: 7 }]);
  mocks.logoutClient.mockResolvedValueOnce();
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "切断" }));
  expect(screen.getByText(/このアプリからの署名の依頼を止め/u)).toBeTruthy();
  // 同じ接続のまま一覧を取り直しても、確認は開いたまま。
  await user.click(screen.getByRole("button", { name: "一覧を更新する" }));
  await waitFor(() => {
    expect(mocks.listClients).toHaveBeenCalledTimes(2);
  });
  await user.click(screen.getByRole("button", { name: "切断する" }));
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
  await user.click(await screen.findByRole("button", { name: "切断" }));
  expect(screen.getByRole("button", { name: "切断する" })).toBeTruthy();
  // 別の端末が切断して、同じアプリがつなぎ直した（新しい世代と接続の位置）。
  mocks.listClients.mockResolvedValue([
    { ...row(false), connectionSeq: 12, session: { generation: 5, state: "known" } },
  ]);
  await user.click(screen.getByRole("button", { name: "一覧を更新する" }));
  expect((await screen.findByRole("alert")).textContent).toContain("切断の確認を閉じました");
  expect(screen.queryByRole("button", { name: "切断する" })).toBeNull();
  expect(mocks.logoutClient).not.toHaveBeenCalled();
  // 新しい接続を切るには、あらためて確認を開く。
  await user.click(screen.getByRole("button", { name: "切断" }));
  mocks.logoutClient.mockResolvedValueOnce();
  await user.click(screen.getByRole("button", { name: "切断する" }));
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
  operationId: "op",
  client,
  expectedGeneration: 3,
  kind: "reauthorize",
  permissions: { signKinds: [1], crypto: [] },
  shown: { permissions: { signKinds: [], crypto: [] }, connectionSeq: 0, narrowedAt },
  provisionalSeq: 43,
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
  expect(narrowingText()).toContain("この操作の承認し直しは未確定です");
  expect(narrowingText()).not.toMatch(EFFECT_CLAIM);

  // 「承認し直しを続ける」: 再開は確定まで確かめた。その直後の一覧の取得だけが失敗する。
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
  expect(screen.getByTestId("list-unconfirmed")).toBeTruthy();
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
  expect(narrowingText()).toContain("この操作の承認し直しは未確定です");
  expect(narrowingText()).not.toMatch(EFFECT_CLAIM);
  expect(narrowingText()).not.toMatch(/すべて取り消/u);
  // 一覧も取れない。続ける操作は残る。
  expect(screen.getByTestId("list-unconfirmed")).toBeTruthy();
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
  expect(narrowingText()).toContain("この操作は、残す許可を承認し直さずに止まりました");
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
  expect(narrowingText()).toContain("この操作の承認し直しは未確定です");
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
  await user.click(screen.getByRole("button", { name: "ブロックする" }));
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
  await user.click(await screen.findByRole("button", { name: "一覧を更新する" }));
  await waitFor(() => {
    expect(mocks.listClients).toHaveBeenCalledTimes(2);
  });
  await waitFor(() => {
    expect(phase()).toBe("paused");
  });
  expect(await currentEffect()).not.toContain("なし（署名のたびに確認）");
  // 通知は、この操作の未確定と、続ける操作だけ。許可の今の効力（止まっている）を言わない。
  expect(narrowingText()).toContain("この操作の承認し直しは未確定です");
  expect(narrowingText()).not.toMatch(EFFECT_CLAIM);
  expect(screen.getByRole("button", { name: "承認し直しを続ける" })).toBeTruthy();
});

test("L-a: a re-approval whose provisional record is verified unwritten says only that this operation stopped, not that a conflict stopped it", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValueOnce([wideRow]).mockResolvedValue([emptiedRow]);
  mocks.revokeRange.mockRejectedValueOnce(
    new NarrowedOnly(new ApiFailure("conflict", 409), client, narrowedAt, "not_applied"),
  );
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  await waitFor(() => {
    expect(phase()).toBe("not_applied");
  });
  expect(narrowingText()).toContain("この操作は、残す許可を承認し直さずに止まりました");
  expect(narrowingText()).toContain("この操作の承認し直しの記録が書かれていないことを確かめました");
  // 照合で止めたとは言わない（検証したのは、この操作の記録が無いことだけ）。今の効力も言わない（L73）。
  expect(narrowingText()).not.toMatch(/止めたと確かめました|重なった/u);
  expect(narrowingText()).not.toMatch(EFFECT_CLAIM);
  expect(screen.queryByRole("button", { name: "承認し直しを続ける" })).toBeNull();
});

test("L-c: a first-step revoke verified unwritten says nothing changed; one that cannot be checked is unconfirmed, without claiming the current effect", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([wideRow]);
  mocks.revokeRange.mockRejectedValueOnce(new RevokeUnsettled(client, false));
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  const absent = await screen.findByRole("alert");
  expect(absent.textContent).toContain("この操作の取り消しは記録されていないと確かめました");
  expect(absent.textContent).toContain("何も変わっていません");
  expect(phase()).toBeUndefined();

  mocks.revokeRange.mockRejectedValueOnce(new RevokeUnsettled(client, undefined));
  await user.click(screen.getByRole("button", { name: "範囲をまとめて取り消す" }));
  await waitFor(() => {
    expect(screen.getByRole("alert").textContent).toContain("確かめられていません（未確定）");
  });
  const unknown = screen.getByRole("alert").textContent;
  expect(unknown).not.toMatch(/何も変わって|取り消しました/u);
  expect(unknown).not.toMatch(EFFECT_CLAIM);
  expect(phase()).toBeUndefined();
});

test("t198-2: an unconfirmed re-approval that could not be saved keeps its resume button, retries in the page and says a reload cannot continue it", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([wideRow]);
  const lost = new ApiFailure("unavailable");
  mocks.revokeRange.mockRejectedValueOnce(
    new NarrowedOnly(lost, client, narrowedAt, "unconfirmed", mine),
  );
  // 保存には無い（書けなかった）。手元の操作の照合は、未確定のまま。
  mocks.savedNarrowings.mockReturnValue([]);
  mocks.reapprovalOutcome.mockResolvedValue("unconfirmed");
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  await waitFor(() => {
    expect(phase()).toBe("unconfirmed");
  });
  expect(narrowingText()).toContain("この操作の承認し直しは未確定です");
  expect(screen.getByTestId("not-saved").textContent).toContain(
    "ページを再読み込みすると、この操作は続けられません",
  );
  // 操作のあとの再開には、保存に無い手元の操作も渡す（ページの中の再試行）。
  expect(mocks.resumeApprovals).toHaveBeenLastCalledWith(expect.anything(), expect.any(Function), [
    mine,
  ]);
  mocks.resumeApprovals.mockClear();
  await user.click(screen.getByRole("button", { name: "承認し直しを続ける" }));
  await waitFor(() => {
    expect(mocks.resumeApprovals).toHaveBeenCalledWith(expect.anything(), expect.any(Function), [
      mine,
    ]);
  });
});

test("t198-2 N3: a stopped re-approval whose cancellation is not yet written keeps the cleanup apart from the stop, retries it in the page and says closing the page loses it", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([wideRow]);
  const leftover: PendingApproval = {
    ...mine,
    stage: "cancel",
    rejected: { code: "conflict", status: 409 },
  };
  mocks.revokeRange.mockRejectedValueOnce(
    new NarrowedOnly(
      new CancelPending("conflict", 409, leftover),
      client,
      narrowedAt,
      "stopped",
      mine,
    ),
  );
  mocks.savedNarrowings.mockReturnValue([]);
  mocks.reapprovalOutcome.mockResolvedValue("stopped");
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  await waitFor(() => {
    expect(phase()).toBe("stopped");
  });
  // 承認の停止（この操作の結果）と、取り消しの後始末（残っている作業）は別に言う。
  expect(narrowingText()).toContain("この操作は、残す許可を承認し直さずに止まりました");
  expect(screen.getByTestId("cleanup").textContent).toContain(
    "仮の記録の取り消しが完了したか、まだ確認できていません",
  );
  expect(screen.getByTestId("cleanup").textContent).toContain("ページを閉じると");
  expect(mocks.resumeApprovals).toHaveBeenLastCalledWith(expect.anything(), expect.any(Function), [
    leftover,
  ]);
  mocks.resumeApprovals.mockClear();
  await user.click(screen.getByRole("button", { name: "後始末を続ける" }));
  await waitFor(() => {
    expect(mocks.resumeApprovals).toHaveBeenCalledWith(expect.anything(), expect.any(Function), [
      leftover,
    ]);
  });
});

/** 取り消しを確かめられなかった（CancelPending）2 段の縮小を、画面から起こす。 */
function stoppedWithCleanup(): PendingApproval {
  const leftover: PendingApproval = {
    ...mine,
    stage: "cancel",
    rejected: { code: "conflict", status: 409 },
  };
  mocks.revokeRange.mockRejectedValueOnce(
    new NarrowedOnly(
      new CancelPending("conflict", 409, leftover),
      client,
      narrowedAt,
      "stopped",
      mine,
    ),
  );
  mocks.reapprovalOutcome.mockResolvedValue("stopped");
  return leftover;
}

test("t198-3 stale stage: a cleanup whose cancel stage could not be saved over an older saved stage of the same operation is retried as the cancel, and closing the page loses it", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([wideRow]);
  const leftover = stoppedWithCleanup();
  // 保存には、同じ操作の古い段階（http）だけが残っている（取消の段階への更新が書けなかった）。
  mocks.savedNarrowings.mockReturnValue([{ ...mine, stage: "http" }]);
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  await waitFor(() => {
    expect(phase()).toBe("stopped");
  });
  // 再開には、メモリの取消の段階を渡す（保存の古い段階から、開始の要求に戻さない）。
  expect(mocks.resumeApprovals).toHaveBeenLastCalledWith(
    expect.anything(),
    expect.any(Function),
    expect.arrayContaining([leftover]),
  );
  // 引き継げるかは、同じ操作の取消の段階が保存できたかで決める。
  expect(screen.getByTestId("cleanup").textContent).toContain("ページを閉じると");
});

test("t198-3 same client: the next narrowing of the same app, even when it stops on a conflict, keeps the unconfirmed cleanup and its retry", async () => {
  protocol.value = 2;
  mocks.listClients.mockResolvedValue([wideRow]);
  const leftover = stoppedWithCleanup();
  mocks.savedNarrowings.mockReturnValue([]);
  render(Page);
  const user = userEvent.setup();
  await revokeWide(user);
  await waitFor(() => {
    expect(phase()).toBe("stopped");
  });
  expect(screen.getByTestId("cleanup")).toBeTruthy();
  // 同じアプリで次の縮小を始め、それが競合で止まる。
  mocks.revokeRange.mockRejectedValueOnce(new ApiFailure("conflict", 409));
  await user.click(screen.getByRole("button", { name: "範囲をまとめて取り消す" }));
  expect(await screen.findByText(/別の操作と重なりました/u)).toBeTruthy();
  expect(screen.getByTestId("cleanup").textContent).toContain("ページを閉じると");
  mocks.resumeApprovals.mockClear();
  await user.click(screen.getByRole("button", { name: "後始末を続ける" }));
  await waitFor(() => {
    expect(mocks.resumeApprovals).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.any(Function),
      expect.arrayContaining([leftover]),
    );
  });
});

test("t198-4: a single-step change refused only transiently says it is not settled yet and how to continue, never that it stopped or grants nothing", async () => {
  protocol.value = 2;
  const { ApprovalPending } = await vi.importActual<{ ApprovalPending: typeof ApiFailure }>(
    "../../lib/ui/clients.ts",
  );
  mocks.listClients.mockResolvedValue([
    { ...row(false), permissionsV2: { signKinds: [], crypto: [] } },
  ]);
  mocks.setSignKind.mockRejectedValueOnce(new ApprovalPending("rate_limited", 429));
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限" }));
  await user.click(required(screen.getAllByRole("switch")[0], "a kind switch"));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("この操作は、まだ確定していません");
  expect(alert.textContent).toContain("一覧を更新する");
  expect(alert.textContent).not.toMatch(/止まりました|付与されることはありません/u);
});

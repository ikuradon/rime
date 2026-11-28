import { cleanup, render, screen, waitFor, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { ApiFailure } from "../../lib/api/error.ts";
import { LogoutStopped, type LogoutResumeResult } from "../../lib/ui/client-logout.ts";
import { ACCOUNT_CHANNEL } from "../../lib/ui/confirm-contract.ts";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

const client = "ab".repeat(32);
const mocks = vi.hoisted(() => ({
  listClients: vi.fn<() => Promise<unknown[]>>(),
  resumeApprovals: vi.fn<() => Promise<number>>(),
  resumeLogouts: vi.fn<() => Promise<LogoutResumeResult[]>>(),
  logoutClient: vi.fn<(s: unknown, row: unknown) => Promise<void>>(),
  restrictClient: vi.fn<(s: unknown, c: string, e: string, g: number) => Promise<void>>(),
  approveClient:
    vi.fn<
      (s: unknown, c: string, k: string, p: { methods: string[] }, g: number) => Promise<void>
    >(),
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
      },
      log: {},
      accountId: "aa".repeat(32),
      identity: { signer: { groupKey: "cc".repeat(32) } },
    },
  },
}));
vi.mock("../../lib/ui/clients.ts", () => mocks);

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
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

test("edits a connected client's permissions and re-approves with the new set", async () => {
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "権限を変える" }));
  await user.click(screen.getByLabelText("暗号化する（NIP-44）"));
  await user.click(screen.getByRole("button", { name: "この権限にする" }));
  await waitFor(() => {
    expect(mocks.approveClient).toHaveBeenCalledWith(
      expect.anything(),
      client,
      "reauthorize",
      { methods: ["get_public_key", "sign_event", "nip44_encrypt"], kinds: [{ from: 1, to: 1 }] },
      3,
    );
  });
});

test("blocks with the server's generation, then lifts the block with chosen permissions", async () => {
  render(Page);
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "ブロックする" }));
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
  await userEvent.setup().click(await screen.findByRole("button", { name: "ログアウトさせる" }));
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
  await user.click(await screen.findByRole("button", { name: "ログアウトさせる" }));
  expect(screen.getByText("ログアウト中")).toBeTruthy();
  expect(screen.queryByText("ログアウト済み")).toBeNull();
  expect(screen.queryByText("ログアウトしました。")).toBeNull();

  mocks.listClients.mockResolvedValue([{ ...row(false), connected: false, logoutPending: true }]);
  action.reject(new ApiFailure("network"));
  expect((await screen.findByRole("alert")).textContent).toContain(
    "ログアウトを完了できませんでした",
  );
  const retry = await screen.findByRole("button", { name: "ログアウトを再試行する" });
  expect(screen.queryByText("ログアウト済み")).toBeNull();
  mocks.listClients.mockResolvedValue([
    { ...row(false), connected: false, session: { generation: 4, state: "logged_out" } },
  ]);
  await user.click(retry);
  expect(await screen.findByText("ログアウト済み")).toBeTruthy();
  expect(screen.getByText("ログアウトしました。")).toBeTruthy();
});

test("a server-known row with no log permission can still be logged out", async () => {
  mocks.listClients.mockResolvedValue([{ ...row(false), connected: false }]);
  mocks.logoutClient.mockResolvedValueOnce();
  render(Page);
  expect(await screen.findByText("同期中")).toBeTruthy();
  expect(screen.queryByText("ログアウト済み")).toBeNull();
  await userEvent.setup().click(screen.getByRole("button", { name: "ログアウトさせる" }));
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
  const card = screen.getByTitle(key).closest("li");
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
  await screen.findAllByRole("button", { name: "ログアウトを再試行する" });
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
    .click(clientCard(client).getByRole("button", { name: "ログアウトを再試行する" }));
  expect(mocks.logoutClient).toHaveBeenCalledTimes(1);
  expect(clientCard(client).queryByRole("alert")).toBeNull();
  expect(clientCard(other).getByRole("button", { name: "ログアウトを再試行する" })).toBeTruthy();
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

test("shared (API 2): lists what is always confirmed and always denied, and warns before applying an edit", async () => {
  protocol.value = 2;
  const { alwaysConfirm } = await import("../../lib/signer/sign-rules.ts");
  render(Page);
  await screen.findByRole("button", { name: "権限を変える" });
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("アプリ");
  const confirm = screen.getByRole("list", { name: "いつも毎回確認する種類の一覧" });
  expect(within(confirm).getAllByRole("listitem")).toHaveLength(alwaysConfirm.size);
  expect(within(confirm).getByText("プロフィール · kind 0")).toBeTruthy();
  expect(within(confirm).getByText("フォロー · kind 3")).toBeTruthy();
  expect(within(confirm).getAllByText("毎回確認")).toHaveLength(alwaysConfirm.size);
  expect(screen.queryByTestId("legacy-note")).toBeNull();
  const denied = screen.getByRole("list", { name: "常に拒否する種類の一覧" });
  expect(within(denied).getByText(/kind 24133/u)).toBeTruthy();
  // 権限のスイッチは checkbox のまま、状態を role=switch で伝える。適用の前に、保存される範囲と消える許可を伝える。
  await userEvent.setup().click(screen.getByRole("button", { name: "権限を変える" }));
  expect(screen.getAllByRole("switch")).toHaveLength(7);
  const notice = screen.getByTestId("editor-notice").textContent;
  expect(notice).toContain(
    "版 2 の自動署名に反映されるのは、「イベントに署名する」と kind の範囲だけ",
  );
  expect(notice).toContain("暗号などのほかのスイッチは反映されません");
  expect(notice).toContain("相手ごとの暗号の許可は消え");
});

test("legacy (API 1, the default): no always-confirm promise, the legacy rule is explained, no shared warning", async () => {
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
  await screen.findByRole("button", { name: "権限を変える" });
  expect(screen.queryByRole("list", { name: "いつも毎回確認する種類の一覧" })).toBeNull();
  expect(screen.queryByText(/「今後自動」にはできません/u)).toBeNull();
  expect(screen.getByTestId("legacy-note").textContent).toContain("従来の方式（版 1）");
  expect(
    within(screen.getByRole("list", { name: "常に拒否する種類の一覧" })).getByText(/kind 24133/u),
  ).toBeTruthy();
  await userEvent.setup().click(screen.getByRole("button", { name: "権限を変える" }));
  expect(screen.queryByTestId("editor-notice")).toBeNull();
});

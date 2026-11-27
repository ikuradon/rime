import { cleanup, render, screen, waitFor } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { ApiFailure } from "../../lib/api/error.ts";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";

const client = "ab".repeat(32);
const mocks = vi.hoisted(() => ({
  listClients: vi.fn<() => Promise<unknown[]>>(),
  resumeApprovals: vi.fn<() => Promise<number>>(),
  restrictClient: vi.fn<(s: unknown, c: string, e: string, g: number) => Promise<void>>(),
  approveClient:
    vi.fn<
      (s: unknown, c: string, k: string, p: { methods: string[] }, g: number) => Promise<void>
    >(),
}));

vi.mock("../../lib/ui/app.svelte.ts", () => ({
  app: {
    phase: "ready",
    account: {
      api: {},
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
  mocks.resumeApprovals.mockResolvedValue(0);
  mocks.listClients.mockResolvedValue([row(false)]);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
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
  mocks.restrictClient.mockRejectedValueOnce(new ApiFailure("conflict", 409));
  render(Page);
  await userEvent.setup().click(await screen.findByRole("button", { name: "ログアウトさせる" }));
  await waitFor(() => {
    expect(mocks.listClients).toHaveBeenCalledTimes(2);
  });
  expect(screen.getByRole("alert").textContent).toContain("別の端末が先に");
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
  expect(await screen.findByText(/別の端末が先に/u)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "解除して承認する" })).toBeNull();
  expect(screen.getByRole("button", { name: "ブロックを解除する" })).toBeTruthy();
});

test("a failing resume of a saved approval is shown, not swallowed", async () => {
  mocks.resumeApprovals.mockRejectedValueOnce(new ApiFailure("conflict", 409));
  render(Page);
  expect(await screen.findByText(/中断していた承認を完了できませんでした/u)).toBeTruthy();
  expect(await screen.findByText("接続中")).toBeTruthy();
});

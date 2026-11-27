import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, expect, test, vi } from "vite-plus/test";

const now = 2_000_000;
const mocks = vi.hoisted(() => ({
  refresh: vi.fn<() => Promise<void>>(() => Promise.resolve()),
  settle: vi.fn<() => Promise<string>>(),
  members: undefined as ReadonlySet<string> | undefined,
  finish: vi.fn<() => Promise<void>>(),
  list: undefined as unknown,
}));

const kit = (state: "revocation_pending" | "active", at: number) => ({
  device_key: "11".repeat(32),
  name: "Kit",
  kind: "recovery_kit" as const,
  state,
  created_at: 0,
  kit_generation: 1,
  revocation_at: at,
  pairs: [],
});

vi.mock("../../lib/ui/app.svelte.ts", () => ({
  app: {
    phase: "ready",
    account: { api: { now: () => now }, key: { publicKey: "22".repeat(32) } },
    get list() {
      return mocks.list;
    },
    get publishedMembers() {
      return mocks.members;
    },
    refreshDevices: mocks.refresh,
    settleKit: mocks.settle,
  },
}));
vi.mock("../../lib/account/index.ts", () => ({
  cancelRevocation: vi.fn<() => Promise<void>>(),
  cancelTransfer: vi.fn<() => Promise<void>>(),
  revokeDevice: vi.fn<() => Promise<void>>(),
  pairingInvite: () => ({ device_key: "11".repeat(32) }),
  transfers: () => Promise.resolve({ outgoing: [], incoming: [] }),
}));
vi.mock("../../lib/ui/device-flow.ts", () => ({
  addDevice: () => Promise.resolve({ finish: mocks.finish }),
}));

const { default: Page } = await import("./+page.svelte");

const listWith = (device: ReturnType<typeof kit>) => ({
  account_id: "aa".repeat(32),
  user_key: "bb".repeat(32),
  signer_key: "cc".repeat(32),
  devices: [device],
});

afterEach(() => {
  cleanup();
  mocks.members = undefined;
  vi.clearAllMocks();
});

test("a kit in its grace period shows the 4.6 message and can be cancelled", async () => {
  mocks.list = listWith(kit("revocation_pending", now + 3 * 86_400));
  render(Page);
  expect(await screen.findByText(/キットの失効が 3 日後 に効きます/u)).toBeTruthy();
  expect(screen.getByRole("button", { name: "失効を取り消す" })).toBeTruthy();
});

test("a stale list whose grace already ended shows no cancel button and refreshes", async () => {
  mocks.list = listWith(kit("revocation_pending", now));
  render(Page);
  expect(await screen.findByText(/失効の期限に達しました/u)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "失効を取り消す" })).toBeNull();
  expect(screen.queryByText(/あと 1 時間/u)).toBeNull();
  await waitFor(() => {
    expect(mocks.refresh).toHaveBeenCalled();
  });
});

test("a kit's publication failure remains retryable without offering the kit again", async () => {
  mocks.list = {
    ...listWith(kit("active", 0)),
    devices: [
      kit("active", 0),
      { ...kit("active", 0), device_key: "33".repeat(32), state: "enrolling" },
    ],
  };
  mocks.settle.mockRejectedValueOnce(new Error("offline")).mockImplementationOnce(async () => {
    await mocks.finish();
    return "published";
  });
  mocks.finish.mockImplementationOnce(() => Promise.resolve());
  render(Page);
  await fireEvent.input(screen.getByLabelText("招待コード"), {
    target: { value: "rime-pair:test" },
  });
  await fireEvent.change(screen.getByLabelText("種類"), { target: { value: "recovery_kit" } });
  await fireEvent.click(screen.getByRole("button", { name: "追加する" }));

  await screen.findByText(/キットの権限ログを公開できませんでした/u);
  const retry = screen.getByRole("button", { name: "キットの権限ログの公開を再試行" });
  expect(mocks.finish).not.toHaveBeenCalled();
  await fireEvent.click(retry);
  expect(await screen.findByText(/キットの権限ログを公開しました/u)).toBeTruthy();
  expect(mocks.settle).toHaveBeenCalledTimes(2);
  expect(mocks.finish).toHaveBeenCalledTimes(1);
});

test("an activated kit appears as awaiting publication until its key is in a verified checkpoint", async () => {
  mocks.list = { ...listWith(kit("active", 0)), current_kit_generation: 1 };
  const waiting = render(Page);
  expect(await screen.findByText(/復旧キット・権限ログの公開待ち/u)).toBeTruthy();
  expect(screen.queryByText(/世代 1（最新）/u)).toBeNull();
  waiting.unmount();

  mocks.members = new Set([kit("active", 0).device_key]);
  render(Page);
  expect(await screen.findByText(/復旧キット・有効.*世代 1（最新）/u)).toBeTruthy();
});

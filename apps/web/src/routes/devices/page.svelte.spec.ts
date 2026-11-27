import { cleanup, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, expect, test, vi } from "vite-plus/test";

const now = 2_000_000;
const mocks = vi.hoisted(() => ({
  refresh: vi.fn<() => Promise<void>>(),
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
    refresh: mocks.refresh,
  },
}));
vi.mock("../../lib/account/index.ts", () => ({
  cancelRevocation: vi.fn<() => Promise<void>>(),
  cancelTransfer: vi.fn<() => Promise<void>>(),
  revokeDevice: vi.fn<() => Promise<void>>(),
  transfers: () => Promise.resolve({ outgoing: [], incoming: [] }),
}));
vi.mock("../../lib/ui/device-flow.ts", () => ({ addDevice: vi.fn<() => Promise<void>>() }));
vi.mock("../../lib/ui/membership.ts", () => ({ syncMembership: vi.fn<() => Promise<void>>() }));

const { default: Page } = await import("./+page.svelte");

const listWith = (device: ReturnType<typeof kit>) => ({
  account_id: "aa".repeat(32),
  user_key: "bb".repeat(32),
  signer_key: "cc".repeat(32),
  devices: [device],
});

afterEach(() => {
  cleanup();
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

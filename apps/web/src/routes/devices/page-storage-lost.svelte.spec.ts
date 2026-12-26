import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { freshFactory, tab } from "../../lib/storage/test-support.ts";
import { installDialogShim } from "../../lib/ui/components/dialog-test-support.ts";

const mocks = vi.hoisted(() => ({
  settle: vi.fn<() => Promise<string>>(),
  finish: vi.fn<() => Promise<void>>(),
  list: undefined as unknown,
  addDevice: vi.fn<(...args: unknown[]) => Promise<{ finish: () => Promise<void> }>>(),
  db: undefined as unknown,
}));

const kit = {
  device_key: "11".repeat(32),
  name: "Kit",
  kind: "recovery_kit" as const,
  state: "active" as const,
  created_at: 0,
  kit_generation: 1,
  revocation_at: 0,
  pairs: [],
};

vi.mock("../../lib/ui/app.svelte.ts", () => ({
  app: {
    phase: "ready",
    account: {
      accountId: "aa".repeat(32),
      api: { now: () => 2_000_000, origin: "https://rime.example" },
      key: { publicKey: "22".repeat(32) },
      get rt() {
        return { db: mocks.db };
      },
    },
    get list() {
      return mocks.list;
    },
    publishedMembers: undefined,
    refreshDevices: () => Promise.resolve(),
    refresh: () => Promise.resolve(mocks.list),
    refreshMembership: () => Promise.resolve(),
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
  addDevice: (...args: unknown[]) => mocks.addDevice(...args),
}));

const { default: Page } = await import("./+page.svelte");
const { app } = await import("../../lib/ui/app.svelte.ts");

const LOST_COPY =
  "この端末の保存領域に接続できませんでした。キットの権限ログを公開できたかは、まだ確認できていません。再読み込みして、もう一度お試しください。";
let restoreDialog = (): void => {};
const reload = vi.fn<() => void>();

beforeEach(() => {
  restoreDialog = installDialogShim();
  mocks.db = tab(freshFactory());
  mocks.list = {
    account_id: "aa".repeat(32),
    user_key: "bb".repeat(32),
    signer_key: "cc".repeat(32),
    devices: [kit],
  };
  mocks.addDevice.mockResolvedValue({ finish: mocks.finish });
  mocks.finish.mockResolvedValue();
  const { href, origin, pathname, search, hash } = globalThis.location;
  vi.stubGlobal("location", { href, origin, pathname, search, hash, reload });
});

afterEach(() => {
  cleanup();
  restoreDialog();
  document.body.removeAttribute("style");
  // The app outlives the page: a kit left waiting by one test would be resumed in the next.
  app.kitWait = undefined;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  sight("visible");
});

function sight(state: "visible" | "hidden"): void {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  document.dispatchEvent(new Event("visibilitychange"));
}

async function startKit(): Promise<void> {
  render(Page);
  await fireEvent.click(await screen.findByRole("button", { name: "端末を追加する" }));
  await fireEvent.input(screen.getByLabelText("招待コード"), {
    target: { value: "rime-pair:test" },
  });
  await fireEvent.change(screen.getByLabelText("種類"), { target: { value: "recovery_kit" } });
  await fireEvent.click(screen.getByRole("button", { name: "追加する" }));
}

test("a lost storage connection shows the unconfirmed-publication copy and a reload button, and never reloads by itself", async () => {
  const secret = "platform-detail-that-must-not-be-shown";
  mocks.settle
    .mockRejectedValueOnce(new DOMException(secret, "UnknownError"))
    .mockImplementationOnce(async () => {
      await mocks.finish();
      return "published";
    });
  await startKit();

  expect(await screen.findByText(LOST_COPY)).toBeTruthy();
  expect(screen.queryByText(/公開できませんでした/u)).toBeNull();
  expect(screen.queryByText(/UnknownError/u)).toBeNull();
  expect(document.body.textContent).not.toContain(secret);
  expect(reload).not.toHaveBeenCalled();
  expect(mocks.finish).not.toHaveBeenCalled();

  await fireEvent.click(screen.getByRole("button", { name: "再読み込み" }));
  expect(reload).toHaveBeenCalledOnce();

  // The job is intact: retrying in place still settles it once, and the reload offer goes away.
  await fireEvent.click(screen.getByRole("button", { name: "キットの権限ログの公開を再試行" }));
  expect(await screen.findByText(/復旧キットが有効になりました/u)).toBeTruthy();
  expect(mocks.settle).toHaveBeenCalledTimes(2);
  expect(mocks.finish).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("button", { name: "再読み込み" })).toBeNull();
  expect(screen.queryByText(LOST_COPY)).toBeNull();
});

// t549: iOS can end the storage of an app in the background. The user has to do nothing about it.
test("a storage lost in the background is not shown, and the wait goes on by itself in front", async () => {
  const lost = Promise.withResolvers<string>();
  mocks.settle.mockReturnValueOnce(lost.promise).mockResolvedValueOnce("published");
  await startKit();
  await waitFor(() => {
    expect(mocks.settle).toHaveBeenCalledOnce();
  });
  sight("hidden");
  lost.reject(new DOMException("lost", "UnknownError"));
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
  expect(mocks.settle).toHaveBeenCalledOnce();
  expect(screen.queryByText(LOST_COPY)).toBeNull();
  sight("visible");
  expect(await screen.findByText(/復旧キットが有効になりました/u)).toBeTruthy();
  expect(mocks.settle).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(LOST_COPY)).toBeNull();
});

test("a storage that stays lost after the return is shown", async () => {
  const lost = Promise.withResolvers<string>();
  mocks.settle
    .mockReturnValueOnce(lost.promise)
    .mockRejectedValueOnce(new DOMException("lost", "UnknownError"));
  await startKit();
  await waitFor(() => {
    expect(mocks.settle).toHaveBeenCalledOnce();
  });
  sight("hidden");
  sight("visible");
  // The page may learn of the loss only when it runs again.
  lost.reject(new DOMException("lost", "UnknownError"));
  expect(await screen.findByText(LOST_COPY)).toBeTruthy();
  expect(mocks.settle).toHaveBeenCalledTimes(2);
});

test("a closing connection is treated the same way", async () => {
  mocks.settle.mockRejectedValueOnce(
    new DOMException("The database connection is closing.", "InvalidStateError"),
  );
  await startKit();
  expect(await screen.findByText(LOST_COPY)).toBeTruthy();
  expect(screen.getByRole("button", { name: "再読み込み" })).toBeTruthy();
});

test("any other failure keeps its own text and offers no reload", async () => {
  mocks.settle.mockRejectedValueOnce(new Error("offline"));
  await startKit();
  expect(
    await screen.findByText(
      "キットの権限ログを公開できませんでした。予期しない問題が起きました（Error）。もう一度試してください。",
    ),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "再読み込み" })).toBeNull();
  expect(screen.getByRole("button", { name: "キットの権限ログの公開を再試行" })).toBeTruthy();
});

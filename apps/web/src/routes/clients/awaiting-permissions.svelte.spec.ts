// t549: a device that was just added reads no apps before its permissions arrive. The band says so; the page raises no alarm
// beside it, and shows the list by itself once they are there.
import { cleanup, render, screen } from "@testing-library/svelte";
// oxlint-disable-next-line import/no-unassigned-import -- the marks of unknown results are read from IndexedDB
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { fakeLocks } from "../../lib/ui/send-gate-test-support.ts";
import { PermissionLogStopped } from "../../lib/ui/client-settings.ts";

const mocks = vi.hoisted(() => ({ listClients: vi.fn<() => Promise<unknown[]>>() }));
const app = $state({
  phase: "ready",
  account: {
    api: { protocol: 2, now: () => 1_800_000_000 },
    log: {},
    accountId: "aa".repeat(32),
    identity: { signer: { groupKey: "cc".repeat(32) }, user: { groupKey: "ee".repeat(32) } },
  },
  addedHere: undefined as boolean | undefined,
  permissionDiagnostic: undefined as { reason: string } | undefined,
  publishedMembers: undefined as ReadonlySet<string> | undefined,
  get awaitingPermissions(): boolean {
    return this.addedHere === true && this.permissionDiagnostic !== undefined;
  },
});
vi.mock("../../lib/ui/app.svelte.ts", () => ({ app }));
vi.mock("../../lib/ui/signer.ts", () => ({ pageSigner: () => ({ sharedOutbound: {} }) }));
vi.mock("../../lib/ui/clients.ts", () => ({
  listClients: mocks.listClients,
  resumeApprovals: () => Promise.resolve(0),
  resumeLogouts: () => Promise.resolve([]),
  savedNarrowings: () => [],
  newerOperations: () => [],
  ApprovalUnconfirmed: Error,
  CancelPending: Error,
}));
const { default: Page } = await import("./+page.svelte");

const ALARM = /アプリの許可を確認できなかったため/u;

beforeEach(() => {
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { locks: fakeLocks() }));
  mocks.listClients.mockReset();
  mocks.listClients.mockRejectedValueOnce(new PermissionLogStopped("no_epoch_keys"));
  mocks.listClients.mockResolvedValue([]);
  app.permissionDiagnostic = { reason: "no_epoch_keys" };
  app.publishedMembers = undefined;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("an added device waits without an alarm, and the list comes with the permissions", async () => {
  app.addedHere = true;
  render(Page);
  await vi.waitFor(() => {
    expect(screen.queryByText("読み込んでいます…")).toBeNull();
  });
  expect(mocks.listClients).toHaveBeenCalledOnce();
  expect(screen.queryByText(ALARM)).toBeNull();
  expect(screen.queryByText("アプリの一覧を読めませんでした。")).toBeNull();

  app.permissionDiagnostic = undefined;
  app.publishedMembers = new Set(["11".repeat(32)]);
  expect(await screen.findByText(/^まだアプリはありません。/u)).toBeTruthy();
  expect(mocks.listClients).toHaveBeenCalledTimes(2);
});

test("a device that waits for nobody keeps the alarm", async () => {
  app.addedHere = false;
  render(Page);
  expect((await screen.findByRole("alert")).textContent).toMatch(ALARM);
  expect(screen.getByText("アプリの一覧を読めませんでした。")).toBeTruthy();
});

/* oxlint-disable typescript/no-unsafe-type-assertion, eslint/no-inline-comments, eslint/max-lines-per-function -- 偽の device-flow で画面を動かす */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { SAS_EMOJI } from "../../lib/pairing/emoji-table.ts";
import { shownEmoji } from "../../lib/pairing/emoji.ts";
import type { SasView } from "../../lib/pairing/sas-driver.ts";

const SID = "0123456789abcdef0123456789abcdef";
const mocks = vi.hoisted(() => ({
  startSasAdding: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  addAfterSas: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  addDevice: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  views: [] as ((view: SasView) => void)[],
  list: { devices: [] as unknown[], account_id: "aa".repeat(32) } as unknown,
}));

vi.mock("../../lib/ui/app.svelte.ts", () => ({
  app: {
    phase: "ready",
    account: {
      api: { now: () => 2_000_000, origin: "https://rime.example" },
      key: { publicKey: "22".repeat(32) },
    },
    get list() {
      return mocks.list;
    },
    publishedMembers: undefined,
    refreshDevices: () => Promise.resolve(),
    refresh: () => Promise.resolve(),
    refreshMembership: () => Promise.resolve(),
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
  startSasAdding: (...args: unknown[]) => mocks.startSasAdding(...args),
  addAfterSas: (...args: unknown[]) => mocks.addAfterSas(...args),
  closeAdding: (
    _account: unknown,
    adding: { trial: { close(reason: string): Promise<void> } },
    reason: string,
  ) => adding.trial.close(reason),
}));

const { default: Page } = await import("./+page.svelte");

function driver() {
  return {
    confirm: vi.fn<() => Promise<void>>(() => Promise.resolve()),
    reject: vi.fn<() => void>(),
    stop: vi.fn<() => void>(),
    remainingMs: () => 540_000,
    result: () => new Promise<never>(() => {}),
  };
}

beforeEach(() => {
  mocks.views.length = 0;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const comparing = (): SasView => ({
  phase: "comparing",
  sid: SID,
  emoji: shownEmoji(Uint8Array.from([3, 3, 62, 0, 63, 21, 4])),
  reason: undefined,
});

async function begin(view: SasView = comparing()) {
  const d = driver();
  const trial = { close: vi.fn<(reason: string) => Promise<void>>(() => Promise.resolve()) };
  mocks.startSasAdding.mockImplementation((_account, _sid, onView) => {
    mocks.views.push(onView as (view: SasView) => void);
    queueMicrotask(() => {
      (onView as (view: SasView) => void)(view);
    });
    return Promise.resolve({ trial, driver: d });
  });
  render(Page);
  await fireEvent.input(screen.getByLabelText("照合コード"), { target: { value: SID } });
  await fireEvent.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  return { d, trial };
}

test("a code of the wrong shape is refused before anything is recorded or sent", async () => {
  render(Page);
  await fireEvent.input(screen.getByLabelText("照合コード"), { target: { value: "xyz" } });
  await fireEvent.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  expect((await screen.findByRole("alert")).textContent).toContain("32 桁");
  expect(mocks.startSasAdding).not.toHaveBeenCalled();
  // upper case and spaces are not normalized into a different sid either
  await fireEvent.input(screen.getByLabelText("照合コード"), {
    target: { value: SID.toUpperCase() },
  });
  await fireEvent.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  expect(mocks.startSasAdding).not.toHaveBeenCalled();
});

test("all seven emoji show together with position, number and name, and nothing is pre-selected", async () => {
  await begin();
  const list = await screen.findByRole("list", { name: /1番目 馬（Horse）/u });
  const items = list.querySelectorAll("li");
  expect(items).toHaveLength(7);
  expect(items[0]?.textContent).toContain("1番目・3");
  expect(items[0]?.textContent).toContain("馬（Horse）");
  expect(items[1]?.textContent).toContain("馬（Horse）"); // a repeat is kept
  expect(items[2]?.textContent).toContain(SAS_EMOJI[62]?.name);
  expect(items[6]?.textContent).toContain("7番目・4");
  const same = screen.getByRole("button", { name: "7 個とも同じ順で同じ" });
  const different = screen.getByRole("button", { name: "違う・中止" });
  expect(document.activeElement).not.toBe(same);
  expect(document.activeElement).not.toBe(different);
  // device names and relay text are not part of the comparison
  expect(document.body.textContent).not.toContain("22".repeat(32));
});

test("'different' stops the attempt and 'same' confirms exactly once", async () => {
  const { d } = await begin();
  await fireEvent.click(await screen.findByRole("button", { name: "違う・中止" }));
  expect(d.reject).toHaveBeenCalledTimes(1);
  expect(d.confirm).not.toHaveBeenCalled();
  cleanup();
  vi.clearAllMocks();
  const second = await begin();
  await fireEvent.click(await screen.findByRole("button", { name: "7 個とも同じ順で同じ" }));
  expect(second.d.confirm).toHaveBeenCalledTimes(1);
  expect(second.d.reject).not.toHaveBeenCalled();
});

test("cancelling closes the generation first", async () => {
  const { trial } = await begin({
    phase: "waiting",
    sid: SID,
    emoji: undefined,
    reason: undefined,
  });
  await fireEvent.click(await screen.findByRole("button", { name: "中止する" }));
  await waitFor(() => {
    expect(trial.close).toHaveBeenCalledWith("cancelled");
  });
});

test("an ended attempt shows why in plain words", async () => {
  await begin({ phase: "aborted", sid: SID, emoji: undefined, reason: "expired" });
  expect((await screen.findByRole("alert")).textContent).toContain("10 分が過ぎました");
});

test("a start the storage refuses (budget) shows the limit and starts nothing else", async () => {
  const { PairingStartError } = await import("../../lib/storage/index.ts");
  mocks.startSasAdding.mockRejectedValue(
    new PairingStartError("budget_exhausted", Date.now() + 3600_000),
  );
  render(Page);
  await fireEvent.input(screen.getByLabelText("照合コード"), { target: { value: SID } });
  await fireEvent.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  expect((await screen.findByRole("alert")).textContent).toContain("24 時間に 3 回まで");
});

test("H3: leaving the page while the SAS start is pending closes what the start returns", async () => {
  const gate = Promise.withResolvers<unknown>();
  mocks.startSasAdding.mockImplementation(() => gate.promise);
  const view = render(Page);
  await fireEvent.input(screen.getByLabelText("照合コード"), { target: { value: SID } });
  await fireEvent.click(screen.getByRole("button", { name: "絵文字で照合する" }));
  await waitFor(() => {
    expect(mocks.startSasAdding).toHaveBeenCalled();
  });
  view.unmount();
  const trial = { close: vi.fn<(reason: string) => Promise<void>>(() => Promise.resolve()) };
  const d = driver();
  gate.resolve({ trial, driver: d });
  await waitFor(() => {
    expect(trial.close).toHaveBeenCalledWith("page-closed");
  });
  expect(d.stop).toHaveBeenCalled();
});

test("R5: 'added' is shown only once the device itself is confirmed, not when the list merely looks done", async () => {
  // the list already has an active device and nobody enrolling: the old rule would say "done"
  mocks.list = {
    devices: [
      {
        device_key: "22".repeat(32),
        name: "Mine",
        kind: "browser",
        state: "active",
        created_at: 0,
        pairs: [],
      },
    ],
    account_id: "aa".repeat(32),
  };
  let confirmed = false;
  const finish = vi.fn<() => Promise<void>>(() => Promise.resolve());
  mocks.addDevice.mockResolvedValue({
    recipientKey: "33".repeat(32),
    confirmed: () => Promise.resolve(confirmed),
    finish,
    close: vi.fn<(reason: string) => Promise<void>>(() => Promise.resolve()),
  });
  render(Page);
  await fireEvent.input(screen.getByLabelText("招待コード"), { target: { value: "rime-pair:x" } });
  await fireEvent.click(screen.getByRole("button", { name: "追加する" }));
  await waitFor(() => {
    expect(mocks.addDevice).toHaveBeenCalled();
  });
  await new Promise<void>((done) => {
    setTimeout(done, 3600);
  });
  expect(finish).not.toHaveBeenCalled();
  expect(screen.queryByText("端末が追加されました。")).toBeNull();
  confirmed = true;
  await waitFor(
    () => {
      expect(finish).toHaveBeenCalledTimes(1);
    },
    { timeout: 5000 },
  );
  expect(await screen.findByText("端末が追加されました。")).toBeTruthy();
}, 20_000);

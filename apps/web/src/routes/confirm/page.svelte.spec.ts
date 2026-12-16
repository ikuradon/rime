import { cleanup, render, screen, waitFor, within } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { FakeChannel, ids, pending } from "../../lib/ui/confirm-support.ts";
import { freshFactory, stallTransactions, tab } from "../../lib/storage/test-support.ts";
import { READ_STALLED_NOTICE } from "../../lib/ui/storage-stall.ts";

const accountId = "aa".repeat(32);
const jobId = "bb".repeat(32);
const deadline = 4_000_000_000;

const mocks = vi.hoisted(() => ({
  now: 1000,
  request: vi.fn<(method: string, path: string) => Promise<{ state: string }>>(),
  channel: { current: undefined as FakeChannel | undefined },
  list: [] as { device_key: string; kind: string; state: string }[],
  onRead: undefined as (() => void) | undefined,
}));

vi.mock("$app/state", () => ({
  page: {
    url: new URL(`http://localhost/confirm?account=${accountId}&job=${jobId}&deadline=${deadline}`),
  },
}));
vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));
vi.mock("../../lib/ui/app.svelte.ts", () => ({
  app: {
    phase: "ready",
    account: {
      accountId,
      rt: { db: {} },
      key: { publicKey: "self" },
      api: { now: () => mocks.now, request: mocks.request },
    },
    get list() {
      return { account_id: accountId, devices: mocks.list };
    },
  },
}));
vi.mock("../../lib/ui/confirm-mailbox.ts", () => ({
  openApprovalMailbox: (_db: unknown, _ids: unknown, onRead?: () => void) => {
    mocks.onRead = onRead;
    return mocks.channel.current;
  },
}));

const { default: Page } = await import("./+page.svelte");
const { app } = await import("../../lib/ui/app.svelte.ts");
const mainReadwrite = (mode: IDBTransactionMode, name: string): boolean =>
  mode === "readwrite" && name === "rime";

/** The latest mailbox's successful read, with no reply from the SW. */
function mailboxRead(): void {
  if (mocks.onRead === undefined) throw new Error("no mailbox read callback");
  mocks.onRead();
}

function channel(): FakeChannel {
  const current = mocks.channel.current;
  if (current === undefined) throw new Error("no channel");
  return current;
}

beforeEach(() => {
  mocks.channel.current = new FakeChannel();
  mocks.now = 1000;
  mocks.list = [{ device_key: "self", kind: "browser", state: "active" }];
  mocks.request.mockResolvedValue({ state: "open" });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test("waiting points to the other device and explains the redelivery delay", async () => {
  mocks.list.push({ device_key: "other", kind: "browser", state: "active" });
  render(Page);
  expect(await screen.findByText(/ほかの端末が先に確認している場合/u)).toBeTruthy();
  expect(await screen.findByText(/最大 30\s*秒ほどかかる/u)).toBeTruthy();
  expect(channel().count("approval.get")).toBeGreaterThan(0);
});

test("does not suggest another device when only this browser can receive requests", async () => {
  mocks.list.push(
    { device_key: "kit", kind: "recovery_kit", state: "active" },
    { device_key: "removed", kind: "browser", state: "revoked" },
    { device_key: "new", kind: "browser", state: "enrolling" },
  );
  render(Page);
  expect(await screen.findByText(/この端末で確認が始まるのを待っています/u)).toBeTruthy();
  expect(screen.queryByText(/ほかの端末が先に確認している場合/u)).toBeNull();
});

test("details, minimal default, decide with the attempt, accepted is not success until done", async () => {
  render(Page);
  await waitFor(() => {
    expect(channel().count("approval.get")).toBeGreaterThan(0);
  });
  channel().emit(pending("a1"));
  expect(await screen.findByText("App")).toBeTruthy();
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "承認する" }));
  expect(channel().sent.at(-1)).toMatchObject({
    type: "approval.decide",
    attempt: "a1",
    approval: { kind: "allow", permissions: { methods: ["get_public_key"], kinds: [] } },
  });
  channel().emit({ type: "approval.accepted", ...ids, attempt: "a1" });
  expect(await screen.findByText(/受け付けました/u)).toBeTruthy();
  expect(screen.queryByText(/完了しました/u)).toBeNull();
  channel().emit({ type: "approval.closed", ...ids, reason: "decided" });
  expect(await screen.findByText(/完了しました/u)).toBeTruthy();
});

test("a re-delivered pending lets the user decide again on the same screen", async () => {
  render(Page);
  await waitFor(() => {
    expect(channel().count("approval.get")).toBeGreaterThan(0);
  });
  channel().emit(pending("a1"));
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "拒否する" }));
  channel().emit({ type: "approval.accepted", ...ids, attempt: "a1" });
  channel().emit(pending("a2"));
  expect(await screen.findByText(/もう一度、内容を確かめて/u)).toBeTruthy();
  await user.click(screen.getByRole("button", { name: "拒否する" }));
  expect(channel().count("approval.decide")).toBe(2);
});

test("the page sends nothing about the job except the outcome read, and holds no Web Lock", async () => {
  vi.stubGlobal("navigator", { locks: undefined });
  render(Page);
  await waitFor(
    () => {
      expect(mocks.request).toHaveBeenCalled();
    },
    { timeout: 3000 },
  );
  const sent = mocks.request.mock.calls.map(([method, path]) => `${method} ${path}`);
  expect(new Set(sent)).toEqual(new Set([`GET /v1/jobs/${jobId}/outcome`]));
  vi.unstubAllGlobals();
});

test("past the deadline it says the request is over", async () => {
  mocks.now = deadline + 1;
  render(Page);
  expect(await screen.findByText(/受付は終わりました/u)).toBeTruthy();
});

test("reopening a completed legacy job after its deadline shows the server result without inputs", async () => {
  mocks.now = deadline + 1;
  const result = Promise.withResolvers<{ state: string }>();
  mocks.request.mockReturnValue(result.promise);
  render(Page);
  expect(await screen.findByText(/受付は終わりました/u)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "承認する" })).toBeNull();
  result.resolve({ state: "completed" });
  expect(await screen.findByText(/完了しました/u)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "承認する" })).toBeNull();
});

test("the remaining time is a bar plus 'あと N 秒' on the waiting and the deciding screens", async () => {
  mocks.now = deadline - 90;
  render(Page);
  const waiting = await screen.findByRole("timer");
  expect(within(waiting).getByText("あと 90 秒")).toBeTruthy();
  expect(waiting.querySelector("progress")?.getAttribute("value")).toBe("90");
  channel().emit(pending("a1"));
  await screen.findByText("App");
  expect(within(screen.getByRole("timer")).getByText("あと 90 秒")).toBeTruthy();
});

// B1 (t443 rework, C): the API 1 confirmation offers no decision before a readwrite of the main database is known to
// run, says so when it does not, and reads the form again once it does.
test("API 1: decisions stay disabled while the main database does not answer, and come back after a fresh read", async () => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the mocked account's storage field
  const account = app.account as unknown as { rt: { db: unknown } };
  const before = account.rt.db;
  account.rt.db = tab(freshFactory());
  const stall = stallTransactions("late", mainReadwrite);
  try {
    render(Page);
    await waitFor(() => {
      expect(channel().count("approval.get")).toBeGreaterThan(0);
    });
    channel().emit(pending("a1"));
    await screen.findByText("App");
    const approve = screen.getByRole<HTMLButtonElement>("button", { name: "承認する" });
    const deny = screen.getByRole<HTMLButtonElement>("button", { name: "拒否する" });
    expect([approve.disabled, deny.disabled]).toEqual([true, true]);
    await userEvent.setup().click(deny);
    expect(channel().count("approval.decide")).toBe(0);
    expect((await screen.findByRole("alert", {}, { timeout: 3000 })).textContent).toBe(
      READ_STALLED_NOTICE,
    );

    const gets = channel().count("approval.get");
    stall.release();
    // The form is read again from the start before a decision is offered.
    await waitFor(
      () => {
        expect(channel().count("approval.get")).toBeGreaterThan(gets);
      },
      { timeout: 3000 },
    );
    channel().emit(pending("a2"));
    await waitFor(() => {
      expect(screen.getByRole<HTMLButtonElement>("button", { name: "拒否する" }).disabled).toBe(
        false,
      );
    });
    expect(screen.queryByRole("alert")).toBeNull();
  } finally {
    stall.restore();
    account.rt.db = before;
  }
});

// B1 (t443 rework 2): after the recovery, a mailbox read that succeeded removes the notice even when the SW sends no
// reply; the screen then claims nothing it has not read.
test("API 1: after the recovery a successful mailbox read with no reply removes the stalled notice", async () => {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the mocked account's storage field
  const account = app.account as unknown as { rt: { db: unknown } };
  const before = account.rt.db;
  account.rt.db = tab(freshFactory());
  const stall = stallTransactions("late", mainReadwrite);
  try {
    render(Page);
    await screen.findByRole("alert", {}, { timeout: 3000 });
    const gets = channel().count("approval.get");
    stall.release();
    await waitFor(
      () => {
        expect(channel().count("approval.get")).toBeGreaterThan(gets);
      },
      { timeout: 3000 },
    );
    // The recovery's fresh read has not answered yet: the notice stays.
    expect(screen.getByRole("alert").textContent).toBe(READ_STALLED_NOTICE);
    mailboxRead();
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
    });
    expect(screen.queryByRole("button", { name: "承認する" })).toBeNull();
    expect(await screen.findByText(/この端末で確認が始まるのを待っています/u)).toBeTruthy();
  } finally {
    stall.restore();
    account.rt.db = before;
  }
});

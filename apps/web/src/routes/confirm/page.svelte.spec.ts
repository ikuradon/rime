import { cleanup, render, screen, waitFor } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { Approval, ApprovalRequest } from "../../lib/ui/confirm-contract.ts";
import type * as ConfirmModule from "../../lib/ui/confirm.ts";
import { FakeChannel } from "../../lib/ui/confirm-support.ts";

const accountId = "aa".repeat(32);
const jobId = "bb".repeat(32);
const deadline = 4_000_000_000;

type Approve = (notice: ApprovalRequest, signal: AbortSignal) => Promise<Approval>;

const mocks = vi.hoisted(() => ({
  held: false,
  now: 1000,
  handlePush: vi.fn<(message: unknown, approve: Approve) => Promise<unknown>>(),
  channel: { current: undefined as FakeChannel | undefined },
}));

vi.mock("$app/state", () => ({
  page: {
    url: new URL(`http://localhost/confirm?account=${accountId}&job=${jobId}&deadline=${deadline}`),
  },
}));
vi.mock("$app/paths", () => ({ resolve: (path: string) => path }));
vi.mock("../../lib/ui/app.svelte.ts", () => ({
  app: { phase: "ready", account: { api: { now: () => mocks.now } } },
}));
vi.mock("../../lib/ui/signer.ts", () => ({
  gatedAccount: (account: unknown) => account,
  pageSigner: (_account: unknown, approve: Approve) => ({
    handlePush: (message: unknown) => mocks.handlePush(message, approve),
  }),
}));
vi.mock("../../lib/ui/confirm.ts", async (original) => ({
  ...(await original<typeof ConfirmModule>()),
  openApprovalChannel: () => mocks.channel.current,
}));

const { default: Page } = await import("./+page.svelte");

const request: ApprovalRequest = {
  accountId,
  jobId,
  client: "cc".repeat(32),
  deadline,
  request: {
    metadata: { name: "Demo App", url: "https://app.example", image: null },
    requestedPermissions: "sign_event:1,nip44_encrypt",
  },
};

function channel(): FakeChannel {
  const current = mocks.channel.current;
  if (current === undefined) throw new Error("no channel");
  return current;
}

beforeEach(() => {
  mocks.channel.current = new FakeChannel();
  mocks.now = 1000;
  vi.stubGlobal("navigator", {
    locks: {
      request: async (
        _name: string,
        _options: unknown,
        run: (lock: object | null) => Promise<void>,
      ) => {
        await run(mocks.held ? null : {});
      },
    },
  });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

test("with a service worker it shows the details and sends the chosen permissions back", async () => {
  mocks.held = true;
  render(Page);
  await waitFor(() => {
    expect(channel().sent[0]).toMatchObject({ type: "approval.get", accountId, jobId });
  });
  channel().emit({ type: "approval.pending", request });
  expect(await screen.findByText("Demo App")).toBeTruthy();
  expect(screen.getByText(/確かめられていません/u)).toBeTruthy();
  // 求めている内容は表示するだけ。何も選ばずに承認しても、付与は公開鍵を教えることだけ。
  expect(screen.getByText(/クライアントが求めている内容/u).textContent).toContain(
    "イベントに署名する",
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "承認する" }));
  expect(channel().sent.at(-1)).toMatchObject({
    type: "approval.decide",
    approval: { kind: "allow", permissions: { methods: ["get_public_key"], kinds: [] } },
  });
  channel().emit({ type: "approval.accepted", accountId, jobId });
  expect(await screen.findByText(/判断を受け付けました/u)).toBeTruthy();
});

test("without a service worker the page takes over the job and records a denial", async () => {
  mocks.held = false;
  const decisions: Approval[] = [];
  mocks.handlePush.mockImplementation(async (_message, approve) => {
    decisions.push(await approve(request, new AbortController().signal));
    return { kind: "completed", eventId: "x" };
  });
  render(Page);
  await userEvent.setup().click(await screen.findByRole("button", { name: "拒否する" }));
  await waitFor(() => {
    expect(decisions).toEqual([{ kind: "deny" }]);
  });
  expect(mocks.handlePush).toHaveBeenCalledWith(
    { type: "job", job_id: jobId, account_id: accountId, deadline },
    expect.anything(),
  );
  expect(await screen.findByText(/判断を受け付けました/u)).toBeTruthy();
});

test("past the deadline it says the request is over and does nothing", async () => {
  mocks.held = false;
  mocks.now = deadline + 1;
  render(Page);
  expect(await screen.findByText(/受付は終わりました/u)).toBeTruthy();
  expect(mocks.handlePush).not.toHaveBeenCalled();
  expect(channel().sent).toEqual([]);
});

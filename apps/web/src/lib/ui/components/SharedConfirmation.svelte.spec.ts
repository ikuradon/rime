/* oxlint-disable typescript/no-unsafe-type-assertion -- only the account fields used by the component */
import type { JobOutcome } from "@rime/api-types";
import { cleanup, render, screen } from "@testing-library/svelte";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { freshFactory, hex, tab } from "../../storage/test-support.ts";
import { SharedMailbox } from "../../worker/shared-mailbox.ts";
import { displayHash } from "../../sync/shared-wire.ts";
import type { Account } from "../account-flow.ts";
import type * as SharedNavigation from "../shared-navigation.ts";

const accountId = hex(1);
const device = hex(2);
const job = hex(3);
const deadline = 2000;
const display = { appName: "app", method: "connect" };
const wait: JobOutcome = {
  job_id: job,
  state: "awaiting_approval",
  approval: { fence: 1, deadline },
  session_applied: false,
};
const mocks = vi.hoisted(() => ({
  outcome: vi.fn<() => Promise<JobOutcome>>(),
  wake: vi.fn<() => Promise<void>>(() => Promise.resolve()),
}));

vi.mock("$app/paths", () => ({ resolve: (url: string) => url }));
vi.mock("../shared-navigation.ts", async (original) => ({
  ...(await original<typeof SharedNavigation>()),
  approvalOutcome: mocks.outcome,
  wakeApproval: mocks.wake,
}));

const { default: SharedConfirmation } = await import("./SharedConfirmation.svelte");

beforeEach(() => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

async function setup() {
  const db = tab(freshFactory());
  const mailbox = new SharedMailbox(db);
  await mailbox.project(
    accountId,
    device,
    wait,
    {
      kind: "approval_pending",
      jobId: job,
      approvalFence: 1,
      display,
      displayHash: displayHash(display),
      client: hex(4),
      requestId: "request",
      requestHash: hex(5),
      expiryResponseEventId: hex(6),
      validUntilMax: 3000,
    },
    undefined,
    new AbortController().signal,
  );
  const account = {
    accountId,
    key: { publicKey: device },
    rt: { db },
    api: { now: () => 1000 },
  } as unknown as Account;
  render(SharedConfirmation, { account, job });
  return mailbox;
}

test.each([
  ["completed", "処理済み"],
  ["expired_with_response", "承認期限切れ"],
  ["closed", "終了しました"],
] as const)(
  "an old confirmation link for %s renders %s without a submit control",
  async (state, label) => {
    mocks.outcome.mockResolvedValue({ job_id: job, state, session_applied: false });
    const mailbox = await setup();
    expect(await screen.findByText(label)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(mocks.wake).not.toHaveBeenCalled();
    expect((await mailbox.read({ account: accountId, device, job }))?.phase).toBe("ready");
  },
);

test("submit refuses a choice when the server has replaced the fence since render", async () => {
  mocks.outcome.mockResolvedValueOnce(wait).mockResolvedValue({
    ...wait,
    approval: { fence: 2, deadline },
  });
  const mailbox = await setup();
  const button = await screen.findByRole("button", { name: "拒否" });
  await userEvent.setup().click(button);
  expect(mocks.outcome).toHaveBeenCalledTimes(2);
  expect((await mailbox.read({ account: accountId, device, job }))?.phase).toBe("ready");
  expect(mocks.wake).not.toHaveBeenCalled();
});

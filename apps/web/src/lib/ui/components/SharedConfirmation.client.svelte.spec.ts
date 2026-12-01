/* oxlint-disable typescript/no-unsafe-type-assertion -- only the account fields used by the component */
/* oxlint-disable import/max-dependencies -- renders the projected confirmation and the pasted preview from the same claim */
// L50（I6 PR 2）: 別の端末の確認ページに、接続したアプリの名前とサイトを、それぞれ「未検証」と出す。申告が空なら鍵を出す。
// QR・貼り付け（ConnectPreview）と同じ表示の規則（docs/i6-shared-switch.md §3）。画像・リンクは出さない。
import type { JobOutcome } from "@rime/api-types";
import { cleanup, render, screen } from "@testing-library/svelte";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { freshFactory, hex, tab } from "../../storage/test-support.ts";
import { approvalFixture, seedCurrentAccount } from "../../storage/test-job-support.ts";
import { displayFor } from "../../signer/shared-proposal.ts";
import { withClaimedClient } from "../../signer/shared-display.ts";
import type { Nip46Request } from "../../policy/index.ts";
import { displayHash } from "../../sync/shared-wire.ts";
import type { Account } from "../account-flow.ts";
import { readNostrConnect } from "../permissions.ts";
import type * as SharedNavigation from "../shared-navigation.ts";
import ConnectPreview from "./ConnectPreview.svelte";

const accountId = hex(1);
const device = hex(2);
const job = hex(3);
const client = "c".repeat(64);
const wait: JobOutcome = {
  job_id: job,
  state: "awaiting_approval",
  approval: { fence: 1, deadline: 2000 },
  session_applied: false,
};
const mocks = vi.hoisted(() => ({
  outcome: vi.fn<() => Promise<JobOutcome>>(),
}));

vi.mock("$app/paths", () => ({ resolve: (url: string) => url }));
vi.mock("../shared-navigation.ts", async (original) => ({
  ...(await original<typeof SharedNavigation>()),
  approvalOutcome: mocks.outcome,
  wakeApproval: () => Promise.resolve(),
}));

const { default: SharedConfirmation } = await import("./SharedConfirmation.svelte");

beforeEach(() => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  mocks.outcome.mockResolvedValue(wait);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function connect(name: string | null, url: string | null): Nip46Request {
  return {
    id: "c1",
    method: "connect",
    signer: hex(9),
    secret: null,
    requestedPermissions: null,
    metadata: { name, url, image: "https://notes.example/icon.png" },
  };
}

async function confirmation(request: Nip46Request) {
  const display = withClaimedClient(displayFor(client, hex(8), request), request);
  const db = tab(freshFactory());
  await seedCurrentAccount(db, device, accountId);
  await approvalFixture(db).project(
    accountId,
    device,
    wait,
    {
      kind: "approval_pending",
      jobId: job,
      approvalFence: 1,
      display,
      displayHash: displayHash(display),
      client,
      requestId: "c1",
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
    log: {},
  } as unknown as Account;
  render(SharedConfirmation, { account, job });
  return screen.findByRole("region", { name: "依頼したアプリ" });
}

function preview(name: string | null, url: string | null): HTMLElement {
  const query = new URLSearchParams({ relay: "wss://relay.example", secret: "s" });
  if (name !== null) query.set("name", name);
  if (url !== null) query.set("url", url);
  query.set("image", "https://notes.example/icon.png");
  const info = readNostrConnect(`nostrconnect://${client}?${query.toString()}`);
  if (info === null) throw new Error("invalid fixture URI");
  const { container } = render(ConnectPreview, { info });
  return container;
}

function shown(region: HTMLElement) {
  const key = region.querySelector(".keybox");
  return {
    text: (region.textContent ?? "").replaceAll(/\s+/gu, " ").trim(),
    links: region.querySelectorAll("a").length,
    images: region.querySelectorAll("img").length,
    key: key?.textContent,
    keyOpen: key?.closest("details")?.open,
  };
}

const key = `鍵を展開して照合する ${client}`;

test.each([
  [
    "Example Notes",
    "https://notes.example:8443/app",
    `未検証のアプリ 『Example Notes』 C cccccccc…cccccc 未検証のサイト: notes.example:8443 ${key}`,
  ],
  ["Example Notes", null, `未検証のアプリ 『Example Notes』 C cccccccc…cccccc ${key}`],
  [
    null,
    "https://notes.example/",
    `未検証のアプリ C cccccccc…cccccc 未検証のサイト: notes.example ${key}`,
  ],
])(
  "the confirmation page marks the claimed name %s and site %s as unverified",
  async (name, url, expected) => {
    const region = await confirmation(connect(name, url));
    const page = shown(region);
    expect(page).toEqual({ text: expected, links: 0, images: 0, key: client, keyOpen: true });
    // QR・貼り付けの確かめと同じ表示の規則。
    cleanup();
    const pasted = shown(preview(name, url));
    expect(pasted.text).toContain(expected);
    expect(pasted).toMatchObject({ links: 0, images: 0, key: client });
  },
);

test("an empty claim omits the field and shows the key to compare instead", async () => {
  const region = await confirmation(
    connect(`${String.fromCodePoint(0x20_2e)}\n`, "http://notes.example"),
  );
  const page = shown(region);
  expect(page).toEqual({
    text: `未検証のアプリ C cccccccc…cccccc ${key}`,
    links: 0,
    images: 0,
    key: client,
    keyOpen: true,
  });
  cleanup();
  expect(
    shown(preview(`${String.fromCodePoint(0x20_2e)}\n`, "http://notes.example")).text,
  ).toContain(page.text);
});

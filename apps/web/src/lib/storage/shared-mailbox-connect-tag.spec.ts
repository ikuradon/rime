/* oxlint-disable typescript/no-unsafe-type-assertion -- reads and writes raw stored rows */
// t418: the device-local connect secret tag on the approval mailbox row (docs/ui-sheets.md 4.5).
import type { JobOutcome } from "@rime/api-types";
import { expect, test } from "vite-plus/test";
import type { ApprovalPending } from "../sync/shared-types.ts";
import { displayHash } from "../sync/shared-wire.ts";
import { STORES } from "./schema.ts";
import { freshFactory, hex, must, rawGet, rawPut, tab } from "./test-support.ts";
import { approvalFixture, seedCurrentAccount } from "./test-job-support.ts";

const account = hex(1);
const device = hex(2);
const job = hex(3);
const tag = hex(0xab);
const deadline = 2000;
const stop = new AbortController().signal;
const wait: JobOutcome = {
  job_id: job,
  state: "awaiting_approval",
  approval: { fence: 1, deadline },
  session_applied: false,
};

function pendingFor(display: ApprovalPending["display"]): ApprovalPending {
  return {
    kind: "approval_pending",
    jobId: job,
    approvalFence: 1,
    client: hex(4),
    requestId: "r",
    requestHash: hex(5),
    display,
    displayHash: displayHash(display),
    expiryResponseEventId: hex(6),
    validUntilMax: 4000,
  };
}

const connect = pendingFor({ appName: "app", method: "connect" });
const ids = { account, device, job };
const key = ["shared", account, device, job];

async function setup() {
  const db = tab(freshFactory());
  await seedCurrentAccount(db, device, account);
  return { db, mailbox: approvalFixture(db) };
}

test("a projection without a tag (older worker or another device) loads as unbound", async () => {
  const { mailbox } = await setup();
  await mailbox.project(account, device, wait, connect, undefined, stop);
  expect(await mailbox.read(ids)).not.toHaveProperty("connectTag");
});

test("the tag is only kept on a connect form and only as a 32-byte hex value", async () => {
  const { db, mailbox } = await setup();
  await mailbox.projectTagged(account, device, wait, connect, tag);
  const stored = (await rawGet(db, STORES.approvalMailbox, key)) as Record<string, unknown>;
  expect(stored["connectTag"]).toBe(tag);
  expect(await mailbox.read(ids)).toMatchObject({ connectTag: tag });
  for (const value of ["", "secret", tag.toUpperCase(), 1, null]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one stored value at a time
    await rawPut(db, STORES.approvalMailbox, key, { ...stored, connectTag: value });
    // oxlint-disable-next-line eslint/no-await-in-loop -- one stored value at a time
    const row = await mailbox.read(ids);
    expect(row).toMatchObject({ phase: "ready" });
    expect(row).not.toHaveProperty("connectTag");
  }
  // A signing form never carries one, even if stored.
  const sign = { appName: "app", method: "sign_event", eventKind: 1, summary: "note" };
  await rawPut(db, STORES.approvalMailbox, key, {
    ...stored,
    display: sign,
    digest: displayHash(sign),
  });
  expect(await mailbox.read(ids)).not.toHaveProperty("connectTag");
});

test("a non-connect projection drops a tag it is given", async () => {
  const { mailbox } = await setup();
  const sign = pendingFor({ appName: "app", method: "sign_event", eventKind: 1, summary: "note" });
  await mailbox.projectTagged(account, device, wait, sign, tag);
  const row = await mailbox.read(ids);
  expect(row).toMatchObject({ phase: "ready" });
  expect(row).not.toHaveProperty("connectTag");
});

test("submitting keeps the tag; a later deadline change of the same form keeps it", async () => {
  const { mailbox } = await setup();
  await mailbox.projectTagged(account, device, wait, connect, tag);
  const row = must(await mailbox.read(ids));
  await expect(mailbox.submit(row, { action: "deny" }, 100)).resolves.toBe(true);
  expect(await mailbox.read(ids)).toMatchObject({ phase: "submitted", connectTag: tag });
  await mailbox.project(
    account,
    device,
    { ...wait, approval: { fence: 1, deadline: deadline + 10 } },
    connect,
    undefined,
    stop,
  );
  expect(await mailbox.read(ids)).toMatchObject({
    phase: "submitted",
    deadline: deadline + 10,
    connectTag: tag,
  });
});

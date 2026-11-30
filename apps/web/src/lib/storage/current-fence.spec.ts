// oxlint-disable vitest/no-conditional-in-test, vitest/no-conditional-expect, eslint/max-lines-per-function -- the same paused operation checks multiple independently selected changes
// oxlint-disable import/max-dependencies, eslint/max-lines -- compare the real storage entry points in one fixture
import { expect, test, vi } from "vite-plus/test";
import { displayHash } from "../sync/shared-wire.ts";
import { observeCurrentDevice } from "./current-device.ts";
import { withJobWriter, fenceJob, jobDevice, jobFenceKey } from "./job-writer.ts";
import { NotificationMailbox } from "./notification-mailbox.ts";
import { LogStore } from "./permission-store.ts";
import { applyRevocationNotice, applyRevokedPairs } from "./revocation.ts";
import { acquireRegistration } from "./ownership.ts";
import { checkRegistration } from "./db.ts";
import { readShare, writeShare } from "./share-store.ts";
import { SharedMailbox } from "./shared-mailbox.ts";
import {
  approvalFixtureOrigin as origin,
  runTestJob,
  seedCurrentAccount,
} from "./test-job-support.ts";
import {
  bytes,
  freshFactory,
  hex,
  rawGet,
  rawPut,
  seedShare,
  snapshotStorage,
  tab,
} from "./test-support.ts";
import { STORES } from "./schema.ts";

const account = hex(1);
const device = hex(2);
const job = hex(3);
const ids = { account, device, job };
const display = { appName: "E2E", method: "connect" };
const pending = {
  kind: "approval_pending",
  jobId: job,
  approvalFence: 1,
  display,
  displayHash: displayHash(display),
  client: hex(4),
  requestId: "original",
  requestHash: hex(5),
  expiryResponseEventId: hex(6),
  validUntilMax: 3000,
} as const;
const wait = {
  job_id: job,
  state: "awaiting_approval",
  approval: { fence: 1, deadline: 2000 },
  session_applied: false,
} as const;
const signal = () => new AbortController().signal;

async function fixture() {
  const factory = freshFactory();
  const db = tab(factory);
  const other = tab(factory);
  await seedCurrentAccount(db, device, account);
  const mailbox = new SharedMailbox(db);
  const ref = await observeCurrentDevice(db, origin, { account, key: device });
  if (ref === undefined) throw new Error("missing current device");
  const scope = { db, origin, deviceKey: device, accountId: account, current: ref };
  return { db, other, ref, mailbox, scope };
}

test.each(["revision", "revocation", "successor"] as const)(
  "a job operation paused across %s cannot restore a form or rotation candidate",
  async (change) => {
    const { db, other, ref, mailbox, scope } = await fixture();
    try {
      await runTestJob(db, origin, account, job, async (writer) => {
        expect(
          await mailbox.project(
            account,
            device,
            wait,
            pending,
            undefined,
            signal(),
            origin,
            writer,
          ),
        ).toBe(true);
        const form = await mailbox.read(ids);
        if (form === undefined) throw new Error("missing old form");
        const log = new LogStore(scope);
        const current = jobDevice(writer);
        if (current === undefined) throw new Error("missing job device");
        const jobLog = new LogStore({ ...scope, current, jobWriter: writer });
        const beforeCandidate = await jobLog.readCandidate();
        // oxlint-disable-next-line vitest/no-conditional-in-test -- pause the same operation at three different state changes
        if (change === "revision")
          await rawPut(other, STORES.meta, "current-device-revision", { v: 5, revision: 1 });
        // oxlint-disable-next-line vitest/no-conditional-in-test -- test the verified revocation transaction in the same pause
        if (change === "revocation")
          await applyRevocationNotice(
            db,
            ref,
            { account_id: account, device_key: device, revoked_at: 1, revoked_pairs: [] },
            () => false,
          );
        // oxlint-disable-next-line vitest/no-conditional-in-test -- model the durable fence already changed by a subsequent lock owner
        if (change === "successor")
          await rawPut(other, STORES.meta, jobFenceKey(ref, account, job), "successor");
        const before = await snapshotStorage(other);
        expect(
          await mailbox.project(account, device, wait, pending, device, signal(), origin, writer),
        ).toBe(false);
        expect(await mailbox.markApprovalNotified(form, signal(), writer, "late")).toBe(false);
        await expect(
          jobLog.saveCandidate(beforeCandidate, {
            invalidated: { candidate: "old", reason: "conflict" },
          }),
        ).rejects.toThrow(/forgotten/u);
        // oxlint-disable-next-line vitest/no-conditional-in-test -- a normal page is independent from changes to the job's fence
        if (change !== "successor") {
          expect(await mailbox.submit(form, { action: "deny" }, 1000)).toBe(false);
          await expect(
            log.saveCandidate(beforeCandidate, {
              invalidated: { candidate: "old", reason: "conflict" },
            }),
          ).rejects.toThrow(/forgotten/u);
        }
        expect(await snapshotStorage(other)).toEqual(before);
      });
    } finally {
      db.close();
      other.close();
    }
  },
);

test.each(["same key new revision", "revocation", "approval fence", "terminal intent"] as const)(
  "notification replacement compares the observation through %s",
  async (change) => {
    const { db, other, ref, mailbox } = await fixture();
    try {
      const observedForm = await runTestJob(db, origin, account, job, async (writer) => {
        await mailbox.project(account, device, wait, pending, undefined, signal(), origin, writer);
        const form = await mailbox.read(ids);
        if (form === undefined) throw new Error("missing current approval");
        expect(await mailbox.markApprovalNotified(form, signal(), writer, "original")).toBe(true);
        return form;
      });
      const journal = new NotificationMailbox(db);
      const observed = await journal.observeReplacement(ids, origin, signal());
      if (observed === undefined) throw new Error("missing replacement observation");
      const changes = {
        "same key new revision": () =>
          rawPut(other, STORES.meta, "current-device-revision", { v: 5, revision: 1 }),
        revocation: () =>
          applyRevocationNotice(
            db,
            ref,
            { account_id: account, device_key: device, revoked_at: 1, revoked_pairs: [] },
            () => false,
          ),
        "approval fence": () =>
          rawPut(other, STORES.approvalMailbox, ["shared", account, device, job], {
            ...observedForm,
            fence: 2,
            notificationInstance: "original",
          }),
        "terminal intent": () =>
          rawPut(other, STORES.approvalMailbox, ["job-notification-cleanup", account, job], {
            id: "new-cleanup",
          }),
      };
      await changes[change]();
      const before = await snapshotStorage(other);
      expect(
        await journal.replace(
          ids,
          { original: "original", instance: "late", fence: 1 },
          signal(),
          observed,
          () => 1000,
        ),
      ).toBe(false);
      expect(await snapshotStorage(other)).toEqual(before);
    } finally {
      db.close();
      other.close();
    }
  },
);

test("a job capability loses its authority when the lock callback returns", async () => {
  const { db, other, ref, mailbox } = await fixture();
  try {
    const locks = {
      request: <T>(_name: string, _options: unknown, callback: (lock: object) => Promise<T>) =>
        callback({}),
    };
    const jobWriter = await withJobWriter(locks, account, job, async (writer) => {
      if (writer === null) throw new Error("missing job writer");
      expect(await fenceJob(db, writer, ref, signal())).toBe(true);
      return writer;
    });
    const before = await snapshotStorage(other);
    await expect(
      mailbox.project(account, device, wait, pending, undefined, signal(), origin, jobWriter),
    ).rejects.toHaveProperty("name", "AbortError");
    expect(await snapshotStorage(other)).toEqual(before);
  } finally {
    db.close();
    other.close();
  }
});

test.each(["submitted", "newer fence"])(
  "projection rereads a concurrently changed row (%s)",
  async (change) => {
    const { db, other, mailbox } = await fixture();
    try {
      await runTestJob(db, origin, account, job, async (writer) => {
        await mailbox.project(account, device, wait, pending, undefined, signal(), origin, writer);
        const original = await mailbox.read(ids);
        if (original === undefined) throw new Error("missing original approval");
        const submitted = {
          ...original,
          phase: "submitted",
          selection: { action: "deny" },
        } as const;
        const newer =
          change === "submitted" ? submitted : { ...submitted, fence: original.fence + 1 };
        let expected: Awaited<ReturnType<typeof snapshotStorage>> | undefined;
        const replaced = vi.spyOn(mailbox, "read").mockImplementationOnce(async () => {
          await rawPut(other, STORES.approvalMailbox, ["shared", account, device, job], newer);
          expected = await snapshotStorage(other);
          return original;
        });
        try {
          expect(
            await mailbox.project(
              account,
              device,
              wait,
              undefined,
              undefined,
              signal(),
              origin,
              writer,
            ),
          ).toBe(change === "submitted");
          expect(replaced).toHaveBeenCalledTimes(2);
          if (change === "submitted") {
            await expect(mailbox.read(ids)).resolves.toBeUndefined();
            await expect(new NotificationMailbox(other).cleanups()).resolves.toMatchObject([
              { account, job, fence: original.fence, device, revision: original.revision },
            ]);
          } else expect(await snapshotStorage(other)).toEqual(expected);
        } finally {
          replaced.mockRestore();
        }
      });
    } finally {
      db.close();
      other.close();
    }
  },
);

test("a partial revocation fences only the listed share and preserves the log and approval", async () => {
  const { db, other, ref, mailbox } = await fixture();
  const revoked = hex(7);
  const active = hex(8);
  const logs = [origin, account, device, "log"];
  try {
    await seedShare(db, revoked, bytes(7));
    await seedShare(db, active, bytes(8));
    await rawPut(db, STORES.permissionLog, logs, { head: { seq: 2, hash: hex(9) } });
    await runTestJob(db, origin, account, job, (writer) =>
      mailbox.project(account, device, wait, pending, undefined, signal(), origin, writer),
    );
    const approval = await mailbox.read(ids);
    expect(await applyRevokedPairs(db, ref, [revoked], () => true)).toMatchObject({
      applied: true,
      deleted: [revoked],
    });
    expect(await mailbox.read(ids)).toEqual(approval);
    expect(await rawGet(db, STORES.permissionLog, logs)).toEqual({
      head: { seq: 2, hash: hex(9) },
    });
    expect(await readShare(db, active)).toEqual(bytes(8));
    const lease = await acquireRegistration(db, { origin, kind: "join", expected: device });
    try {
      const before = await snapshotStorage(other);
      await expect(writeShare(lease.writer, revoked, bytes(7))).rejects.toThrow(/revoked/u);
      expect(await snapshotStorage(other)).toEqual(before);
    } finally {
      await lease.end();
    }
  } finally {
    db.close();
    other.close();
  }
});

test("full revocation closes the old registration and repeated confirmation keeps one revision", async () => {
  const { db, other, ref } = await fixture();
  const lease = await acquireRegistration(db, { origin, kind: "offer", expected: device });
  const notice = { account_id: account, device_key: device, revoked_at: 1, revoked_pairs: [] };
  try {
    expect(await applyRevocationNotice(db, ref, notice, () => false)).toMatchObject({
      applied: true,
    });
    const before = await snapshotStorage(other);
    expect(await rawGet(db, STORES.meta, "registration-owner")).toMatchObject({ held: false });
    await expect(checkRegistration(lease.writer)).rejects.toHaveProperty("name", "AbortError");
    const revoked = await observeCurrentDevice(db, origin, { account, key: device });
    if (revoked === undefined) throw new Error("missing revoked device");
    expect(revoked.revision).toBe(ref.revision + 1);
    expect(await applyRevocationNotice(db, revoked, notice, () => false)).toMatchObject({
      applied: true,
    });
    expect(await snapshotStorage(other)).toEqual(before);
  } finally {
    await lease.end();
    db.close();
    other.close();
  }
});

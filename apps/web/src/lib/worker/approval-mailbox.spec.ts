// oxlint-disable import/max-dependencies, vitest/no-conditional-in-test, eslint/max-lines -- exercise real worker, page controller and saved mailbox together
import { expect, test, vi } from "vite-plus/test";
import { legacyApprovalFixture, seedCurrentAccount } from "../storage/test-job-support.ts";
import { freshFactory, hex, rawCommit, tab } from "../storage/test-support.ts";
import { onSuccess, transact } from "../storage/db.ts";
import { STORES } from "../storage/schema.ts";
import { ids, request } from "../ui/confirm-support.ts";
import { ConfirmController, type OutcomeState } from "../ui/confirm.ts";
import { openApprovalMailbox } from "../ui/confirm-mailbox.ts";
import { jobLockName } from "../ui/confirm-contract.ts";
import { ApprovalMailbox } from "./approval-mailbox.ts";
import { rig } from "./handoff-e2e-support.ts";
import { accountId, job, jobId } from "./handler-support.ts";

async function mailboxRig() {
  const factory = freshFactory();
  const pageDb = tab(factory);
  await seedCurrentAccount(pageDb, hex(7), accountId);
  const connections = [pageDb];
  const r = rig(
    { askDeadline: 1900 },
    {
      mailbox: () => {
        const db = tab(factory);
        connections.push(db);
        return new ApprovalMailbox(db);
      },
      pageChannel: openApprovalMailbox(pageDb, ids),
      hangAfterDecision: true,
    },
  );
  r.channel.dropped = true;
  return {
    r,
    close: () => {
      for (const db of connections) db.close();
    },
  };
}

test("cold page reads a live ask across SW contexts, accepts a fresh attempt after restart, and completes once", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  const { r, close } = await mailboxRig();
  try {
    void r.handler.handle(job);
    const owner = r.handler;
    r.restartSw();
    expect(r.handler).not.toBe(owner);
    expect(r.handler.hub.has(accountId, jobId)).toBe(false);
    r.controller.start();
    await vi.waitFor(
      () => {
        expect(r.controller.state.phase).toBe("ready");
      },
      { timeout: 3000 },
    );
    r.controller.decide({ kind: "allow", permissions: { methods: ["get_public_key"], kinds: [] } });
    await vi.waitFor(
      () => {
        expect(r.controller.state.phase).toBe("accepted");
      },
      { timeout: 3000 },
    );
    expect(r.server).toMatchObject({ decisions: 0, completes: 0 });

    r.locks.forceRelease(jobLockName(accountId, jobId));
    const redelivery = r.handler.handle(job);
    await vi.waitFor(
      () => {
        expect(r.controller.state).toMatchObject({ phase: "ready", again: true });
      },
      { timeout: 3000 },
    );
    expect(r.server).toMatchObject({ claims: 2, decisions: 0, completes: 0 });
    r.controller.decide({ kind: "allow", permissions: { methods: ["get_public_key"], kinds: [] } });
    await vi.waitFor(
      () => {
        expect(r.controller.state.phase).toBe("done");
      },
      { timeout: 3000 },
    );
    await redelivery;
    expect(r.server).toMatchObject({ claims: 2, decisions: 1, completes: 1 });
  } finally {
    r.controller.stop();
    close();
    vi.useRealTimers();
  }
}, 12_000);

test("a cold get needs the live owner and decisions cannot cross attempt boundaries", async () => {
  const factory = freshFactory();
  const a = tab(factory);
  const b = tab(factory);
  await seedCurrentAccount(a, hex(7), ids.accountId);
  const sw = legacyApprovalFixture(a, ids.accountId, ids.jobId);
  const page = new ApprovalMailbox(b);
  const first = { type: "approval.pending", request, attempt: "first" } as const;
  const second = { ...first, attempt: "second" };
  try {
    await sw.publish(first);
    const ticket = await page.get(ids);
    expect(await page.read(ids, ticket)).toBeNull();
    await sw.take(ids, "first");
    expect(await page.read(ids, ticket)).toEqual(first);
    const decision = {
      type: "approval.decide",
      ...ids,
      attempt: "first",
      approval: { kind: "deny" },
    } as const;
    await page.decide(decision);
    expect(await sw.take(ids, "other")).toBeNull();
    expect(await sw.take(ids, "first")).toEqual(decision);
    await sw.publish(second);
    await page.decide(decision);
    expect(await sw.take(ids, "second")).toBeNull();
    expect(await page.read(ids, ticket)).toEqual(second);
    expect(await page.readForPage(ids, ticket)).toEqual(second);
  } finally {
    a.close();
    b.close();
  }
});

const message = { type: "approval.pending", request, attempt: "first" } as const;
const deny = {
  type: "approval.decide",
  ...ids,
  attempt: "first",
  approval: { kind: "deny" },
} as const;

test("only the first decision for an attempt is stored, even across two connections", async () => {
  const factory = freshFactory();
  const a = tab(factory);
  const b = tab(factory);
  await seedCurrentAccount(a, hex(7), ids.accountId);
  const sw = legacyApprovalFixture(a, ids.accountId, ids.jobId);
  const page = new ApprovalMailbox(b);
  try {
    await sw.publish(message);
    await page.decide(deny);
    await sw.decide({
      ...deny,
      approval: { kind: "allow", permissions: { methods: [], kinds: [] } },
    });
    expect(await sw.take(ids, "first")).toEqual(deny);
    expect(await page.read(ids, 0)).toBeNull();
    const accepted = { type: "approval.accepted", ...ids, attempt: "first" } as const;
    await sw.end(accepted, "first");
    expect(await sw.take(ids, "first")).toBeNull();
    expect(await page.read(ids, 0)).toEqual(accepted);
  } finally {
    a.close();
    b.close();
  }
});

test.each([
  { type: "approval.released", ...ids, attempt: "first" },
  { type: "approval.closed", ...ids, reason: "decided" },
] as const)("a cold page receives $type and an old decision cannot reopen it", async (reply) => {
  const db = tab(freshFactory());
  await seedCurrentAccount(db, hex(7), ids.accountId);
  const sw = legacyApprovalFixture(db, ids.accountId, ids.jobId);
  try {
    await sw.publish(message);
    await sw.end(reply, "first");
    const page = new ApprovalMailbox(db);
    const ticket = await page.get(ids);
    await page.decide(deny);
    expect(await page.read(ids, ticket)).toEqual(reply);
    expect(await sw.take(ids, "first")).toBeNull();
  } finally {
    db.close();
  }
});

const savedForm = { request, attempt: message.attempt };
const accepted = { type: "approval.accepted", ...ids, attempt: message.attempt } as const;
const completedMail = { type: "approval.closed", ...ids, reason: "decided" } as const;

test.each([
  ["submitted", null, "open", 1000, { ...savedForm }, 0],
  ["accepted", accepted, "open", 1000, { ...savedForm }, 0],
  ["done", completedMail, "open", 1000, {}, 0],
  ["done", completedMail, "open", 2001, {}, 1],
  ["done", null, "completed", 2001, {}, 1],
  ["closed", null, "open", 2001, {}, 1],
  ["closed", completedMail, "closed", 2001, {}, 1],
] as const)(
  "reopens a legacy mailbox as %s (saved %j, outcome %s, clock %s)",
  async (phase, reply, outcome, now, details, outcomeChecks) => {
    const db = tab(freshFactory());
    await seedCurrentAccount(db, hex(7), ids.accountId);
    const sw = legacyApprovalFixture(db, ids.accountId, ids.jobId);
    const page = new ApprovalMailbox(db);
    const send = vi.spyOn(ApprovalMailbox.prototype, "decide");
    const api = vi.fn<() => Promise<OutcomeState>>(() => Promise.resolve(outcome));
    const controller = new ConfirmController(
      { ...ids, deadline: 2000 },
      { channel: openApprovalMailbox(db, ids), now: () => now, outcome: api, pollMs: 5 },
      () => {},
    );
    try {
      await sw.publish(message);
      await page.decide(deny);
      if (reply !== null) await sw.end(reply, message.attempt);
      send.mockClear();
      controller.start();
      await vi.waitFor(() => {
        expect(controller.state).toMatchObject({ phase, ...details });
        expect(api.mock.calls.length).toBeGreaterThanOrEqual(outcomeChecks);
      });
      controller.decide({ kind: "deny" });
      expect(send).not.toHaveBeenCalled();
    } finally {
      controller.stop();
      send.mockRestore();
      db.close();
    }
  },
);

test("a legacy accepted row without a saved form still restores the receipt", async () => {
  const db = tab(freshFactory());
  await seedCurrentAccount(db, hex(7), ids.accountId);
  const sw = legacyApprovalFixture(db, ids.accountId, ids.jobId);
  const controller = new ConfirmController(
    { ...ids, deadline: 2000 },
    {
      channel: openApprovalMailbox(db, ids),
      now: () => 1000,
      outcome: () => Promise.resolve("open"),
      pollMs: 5,
    },
    () => {},
  );
  try {
    await sw.publish(message);
    await sw.end(accepted, message.attempt);
    await rawCommit(db, [STORES.approvalMailbox], (tx) => {
      const store = tx.objectStore(STORES.approvalMailbox);
      const key = [ids.accountId, ids.jobId];
      onSuccess<unknown>(store.get(key), (row) => {
        if (row === null || typeof row !== "object" || !("acceptedPending" in row))
          throw new Error("accepted row missing");
        delete row.acceptedPending;
        store.put(row, key);
      });
    });
    controller.start();
    await vi.waitFor(() => {
      expect(controller.state).toEqual({ phase: "accepted", attempt: message.attempt });
    });
  } finally {
    controller.stop();
    db.close();
  }
});

test("the expired mailbox refuses decisions and the next get removes the row", async () => {
  const db = tab(freshFactory());
  await seedCurrentAccount(db, hex(7), ids.accountId);
  const box = legacyApprovalFixture(db, ids.accountId, ids.jobId);
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  try {
    await box.publish(message);
    now.mockReturnValue(301_000);
    await box.decide(deny);
    expect(await box.read(ids, 0)).toBeNull();
    expect(await box.take(ids, "first")).toBeNull();
    await box.get({ ...ids, jobId: "cc".repeat(32) });
    const keys = await transact<IDBValidKey[]>(
      db,
      [STORES.approvalMailbox],
      "readonly",
      [],
      (tx, done) => {
        onSuccess(tx.objectStore(STORES.approvalMailbox).getAllKeys(), done);
      },
    );
    expect(keys).toEqual([[ids.accountId, "cc".repeat(32)]]);
  } finally {
    now.mockRestore();
    db.close();
  }
});

// B1 (t443 rework 2): the API 1 confirmation's decision guard counts a mailbox read that found nothing to show.
test("the page's mailbox reports each read that succeeded, also one with no reply, and none after close", async () => {
  const db = tab(freshFactory());
  await seedCurrentAccount(db, hex(7), ids.accountId);
  const onRead = vi.fn<() => void>();
  const channel = openApprovalMailbox(db, ids, onRead);
  try {
    channel.addEventListener(
      "message",
      () => {},
      () => {},
    );
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- the page's mailbox channel, not a window
    channel.postMessage({ type: "approval.get", ...ids });
    await vi.waitFor(() => {
      expect(onRead).toHaveBeenCalledOnce();
    });
    channel.close();
    channel.poll?.();
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(onRead).toHaveBeenCalledOnce();
  } finally {
    db.close();
  }
});

// t450 (t449 M15): only a read that succeeded counts, or the guard would enable decisions on a failed one.
test("the page's mailbox does not report a read that failed", async () => {
  const db = tab(freshFactory());
  await seedCurrentAccount(db, hex(7), ids.accountId);
  const onRead = vi.fn<() => void>();
  const read = vi
    .spyOn(ApprovalMailbox.prototype, "readForPage")
    .mockRejectedValueOnce(new Error("read failed"));
  const channel = openApprovalMailbox(db, ids, onRead);
  try {
    channel.addEventListener(
      "message",
      () => {},
      () => {},
    );
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- the page's mailbox channel, not a window
    channel.postMessage({ type: "approval.get", ...ids });
    await vi.waitFor(() => {
      expect(read).toHaveBeenCalledOnce();
    });
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(onRead).not.toHaveBeenCalled();
    channel.poll?.();
    await vi.waitFor(() => {
      expect(onRead).toHaveBeenCalledOnce();
    });
  } finally {
    channel.close();
    read.mockRestore();
    db.close();
  }
});

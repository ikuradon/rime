import { expect, test, vi } from "vite-plus/test";
import { freshFactory, tab } from "../storage/test-support.ts";
import { ids, request } from "../ui/confirm-support.ts";
import { openApprovalMailbox } from "../ui/confirm-mailbox.ts";
import { jobLockName } from "../ui/confirm-contract.ts";
import { ApprovalMailbox } from "./approval-mailbox.ts";
import { rig } from "./handoff-e2e-support.ts";
import { accountId, job, jobId } from "./handler-support.ts";

function mailboxRig() {
  const factory = freshFactory();
  const pageDb = tab(factory);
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
  const { r, close } = mailboxRig();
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
  const sw = new ApprovalMailbox(a);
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
    await sw.publish(second);
    await page.decide(decision);
    expect(await sw.take(ids, "second")).toBeNull();
    expect(await page.read(ids, ticket)).toEqual(second);
  } finally {
    a.close();
    b.close();
  }
});

/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion, typescript/no-unsafe-assignment -- 試験の差し替え（fake）と、describe の長さ */
import { describe, expect, it, vi } from "vite-plus/test";
import {
  parseApproval,
  type Approval,
  type ApprovalMessage,
  type ApprovalRequest,
} from "../ui/confirm-contract.ts";
import { legacyApprovalFixture, seedCurrentAccount } from "../storage/test-job-support.ts";
import { freshFactory, hex, tab } from "../storage/test-support.ts";
import { ApprovalMailbox } from "./approval-mailbox.ts";
import { ApprovalHub } from "./approvals.ts";

const accountId = "aa".repeat(32);
const jobId = "bb".repeat(32);
const request: ApprovalRequest = {
  accountId,
  jobId,
  client: "cc".repeat(32),
  deadline: 2000,
  request: { metadata: null, requestedPermissions: null },
};
const allow = {
  kind: "allow",
  permissions: { methods: ["sign_event"], kinds: [{ from: 1, to: 1 }] },
};

const attemptOf = (sent: ApprovalMessage[]): string =>
  (sent.findLast((m) => m.type === "approval.pending") as { attempt: string } | undefined)
    ?.attempt ?? "none";

function hub(now = 1000) {
  const sent: ApprovalMessage[] = [];
  const instance = new ApprovalHub(
    { postMessage: (message) => void sent.push(message) },
    () => now,
  );
  instance.begin(accountId, jobId);
  return { sent, instance };
}

describe("approval hub", () => {
  it("resolves approve() with a copy of the user's decision and accepts it once", async () => {
    const { sent, instance } = hub();
    const decision = instance.approve(request, new AbortController().signal);
    instance.receive({
      type: "approval.decide",
      accountId,
      jobId,
      attempt: attemptOf(sent),
      approval: allow,
    });
    const approval: Approval = await decision;
    expect(approval).toEqual(allow);
    expect(approval).not.toBe(allow);
    const count = sent.length;
    instance.receive({
      type: "approval.decide",
      accountId,
      jobId,
      attempt: attemptOf(sent),
      approval: { kind: "deny" },
    });
    instance.receive({ type: "approval.get", accountId, jobId });
    expect(sent).toHaveLength(count);
  });

  it("refuses a decision after the deadline, with no accepted and no closed of its own", () => {
    const { sent, instance } = hub(2000);
    void instance.approve(request, new AbortController().signal);
    sent.length = 0;
    instance.receive({
      type: "approval.decide",
      accountId,
      jobId,
      attempt: attemptOf(sent),
      approval: allow,
    });
    expect(sent).toEqual([]);
  });

  it.each([
    { kind: "allow" },
    { kind: "allow", permissions: { methods: "x", kinds: [] } },
    { kind: "allow", permissions: { methods: [1], kinds: [] } },
    { kind: "allow", permissions: { methods: [], kinds: [{ from: "1", to: 2 }] } },
    { kind: "maybe" },
    null,
  ])("ignores a malformed decision %j", (approval) => {
    const { sent, instance } = hub();
    void instance.approve(request, new AbortController().signal);
    sent.length = 0;
    instance.receive({
      type: "approval.decide",
      accountId,
      jobId,
      attempt: attemptOf(sent),
      approval,
    });
    expect(sent).toEqual([]);
    expect(parseApproval(approval)).toBeNull();
  });

  it("ignores messages for other jobs, malformed ids and unknown types", () => {
    const { sent, instance } = hub();
    void instance.approve(request, new AbortController().signal);
    sent.length = 0;
    instance.receive({ type: "approval.get", accountId: "x", jobId });
    instance.receive({ type: "approval.pending", accountId, jobId });
    instance.receive("approval.get");
    expect(sent).toEqual([]);
    // SW が知らないジョブには答えない（ページがロックを取って代行する）。
    instance.receive({ type: "approval.get", accountId, jobId: "dd".repeat(32) });
    expect(sent).toEqual([]);
  });

  it("does not register a wait for a job it does not hold, or one that is already aborted", () => {
    const { sent, instance } = hub();
    sent.length = 0;
    void instance.approve(request, AbortSignal.abort());
    void instance.approve({ ...request, jobId: "dd".repeat(32) }, new AbortController().signal);
    expect(sent).toEqual([]);
    expect(instance.has(accountId, jobId)).toBe(false);
  });

  it("answers a repeated get with the same detail", () => {
    const { sent, instance } = hub();
    void instance.approve(request, new AbortController().signal);
    instance.receive({ type: "approval.get", accountId, jobId });
    expect(sent.at(-1)).toEqual({ type: "approval.pending", request, attempt: expect.any(String) });
  });

  it("ignores a decide whose attempt is not the current form's (v2)", () => {
    const { sent, instance } = hub();
    void instance.approve(request, new AbortController().signal);
    sent.length = 0;
    instance.receive({
      type: "approval.decide",
      accountId,
      jobId,
      attempt: "old",
      approval: allow,
    });
    expect(sent).toEqual([]);
  });

  it("sends accepted only after the signer's wait received the decision, never after the wait ended", async () => {
    const { sent, instance } = hub();
    const ended = new AbortController();
    const waiting = instance.approve(request, new AbortController().signal);
    instance.receive({
      type: "approval.decide",
      accountId,
      jobId,
      attempt: attemptOf(sent),
      approval: allow,
    });
    // 判断を受け取った（待ちの連鎖に渡った）後に accepted。
    expect(sent.some((m) => m.type === "approval.accepted")).toBe(false);
    await waiting;
    expect(sent.at(-1)).toMatchObject({ type: "approval.accepted" });
    // 署名器が先に待ちを終えた（abort）ときは、保留がなく decide は何も起こさない。
    const second = hub();
    second.instance.approve(request, ended.signal).catch(() => {});
    ended.abort();
    second.sent.length = 0;
    second.instance.receive({
      type: "approval.decide",
      accountId,
      jobId,
      attempt: "x",
      approval: allow,
    });
    expect(second.sent).toEqual([]);
  });

  it("new attempts for each ask, so a re-push shows a new form", () => {
    const first = hub();
    void first.instance.approve(request, new AbortController().signal);
    const a = attemptOf(first.sent);
    void first.instance.finish(accountId, jobId, "released");
    first.instance.begin(accountId, jobId);
    void first.instance.approve(request, new AbortController().signal);
    expect(attemptOf(first.sent)).not.toBe(a);
  });
});

it("the live owner refuses a stored decision delivered at the ask deadline", async () => {
  const db = tab(freshFactory());
  await seedCurrentAccount(db, hex(7), accountId);
  const mailbox = new ApprovalMailbox(db);
  const sent: string[] = [];
  const wait = new AbortController();
  let now = request.deadline - 1;
  const owner = new ApprovalHub(
    {
      postMessage: ({ type }) => {
        sent.push(type);
      },
    },
    () => now,
    mailbox,
  );
  const receive = vi.spyOn(owner, "receive");
  const ids = { accountId, jobId };
  const message = { type: "approval.pending", request, attempt: "first" };
  const deny = {
    type: "approval.decide",
    ...ids,
    attempt: "first",
    approval: { kind: "deny" },
  } as const;
  try {
    await legacyApprovalFixture(db, accountId, jobId).run(async (writer) => {
      const token = owner.begin(accountId, jobId, "first", undefined, writer);
      void owner.approve(request, wait.signal, token);
      await vi.waitFor(async () => {
        expect(await mailbox.read(ids, 0)).toEqual(message);
      });
      now = request.deadline;
      await mailbox.decide(deny);
      await vi.waitFor(
        () => {
          expect(receive).toHaveBeenCalledWith(deny);
        },
        { timeout: 2000 },
      );
      expect(sent).toEqual(["approval.pending"]);
    });
  } finally {
    wait.abort();
    db.close();
  }
});

it("hands the mailbox writes it does not await to the SW event (B1, t443)", async () => {
  const adopted: Promise<unknown>[] = [];
  const gate = Promise.withResolvers<void>();
  const publish = vi.fn<ApprovalMailbox["publish"]>(() => gate.promise);
  const mailbox = {
    publish,
    end: vi.fn<ApprovalMailbox["end"]>(() => Promise.resolve()),
    take: vi.fn<ApprovalMailbox["take"]>(() => Promise.resolve(null)),
  } as unknown as ApprovalMailbox;
  const instance = new ApprovalHub(
    { postMessage: () => {} },
    () => 1000,
    mailbox,
    undefined,
    (pending) => void adopted.push(pending),
  );
  instance.begin(accountId, jobId);
  void instance.approve(request, new AbortController().signal);
  await vi.waitFor(() => {
    expect(publish).toHaveBeenCalled();
  });
  expect(adopted).toHaveLength(1);
  const state = { settled: false };
  void adopted[0]?.finally(() => {
    state.settled = true;
  });
  await new Promise((resolve) => {
    setTimeout(resolve, 20);
  });
  expect(state.settled).toBe(false);
  gate.resolve();
  await vi.waitFor(() => {
    expect(state.settled).toBe(true);
  });
  void instance.finish(accountId, jobId, "released");
});

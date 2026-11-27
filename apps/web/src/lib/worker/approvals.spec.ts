/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- 試験の差し替え（fake）と、describe の長さ */
import { describe, expect, it } from "vite-plus/test";
import type { Approval, ApprovalMessage, ApprovalRequest } from "../ui/confirm-contract.ts";
import { ApprovalHub, parseApproval } from "./approvals.ts";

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
    instance.receive({ type: "approval.decide", accountId, jobId, approval: allow });
    const approval: Approval = await decision;
    expect(approval).toEqual(allow);
    expect(approval).not.toBe(allow);
    const count = sent.length;
    instance.receive({ type: "approval.decide", accountId, jobId, approval: { kind: "deny" } });
    instance.receive({ type: "approval.get", accountId, jobId });
    expect(sent).toHaveLength(count);
  });

  it("refuses to accept a decision after the deadline", () => {
    const { sent, instance } = hub(2000);
    void instance.approve(request, new AbortController().signal);
    instance.receive({ type: "approval.decide", accountId, jobId, approval: allow });
    expect(sent.at(-1)).toMatchObject({ type: "approval.closed", reason: "expired" });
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
    instance.receive({ type: "approval.decide", accountId, jobId, approval });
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
    expect(sent.at(-1)).toEqual({ type: "approval.pending", request });
  });
});

/* oxlint-disable typescript/no-unsafe-type-assertion -- a snapshot with only the fields the result reads */
// t418: the rules of the connect sheet's inline approval (docs/ui-sheets.md 4.5).
import type { JobOutcome } from "@rime/api-types";
import { assert, expect, test } from "vite-plus/test";
import { hex } from "../storage/test-support.ts";
import type { ApprovalChoice, ApprovalPending, HistoryCandidate } from "../sync/shared-types.ts";
import { displayHash } from "../sync/shared-wire.ts";
import { applyRecord, currentRequest, emptyState, withoutSecret } from "../sync/state.ts";
import type { LogDecision, PermissionSnapshot } from "../sync/types.ts";
import type { SharedApprovalRow } from "../worker/shared-mailbox.ts";
import { connectResult, isBound, nextBound } from "./connect-approval.ts";

const account = hex(1);
const device = hex(2);
const job = hex(3);
const client = hex(4);
const tag = hex(0xab);
const secret = "sheet-secret";
const display = { appName: "app", method: "connect" };

function row(fields: Partial<SharedApprovalRow> = {}): SharedApprovalRow {
  return {
    account,
    device,
    job,
    fence: 1,
    digest: displayHash(display),
    deadline: 2000,
    display,
    client,
    phase: "ready",
    connectTag: tag,
    expiresAt: 9999,
    ...fields,
  };
}

test("only a connect row of this account with the same tag is bound", () => {
  expect(isBound(row(), account, tag)).toBe(true);
  const { connectTag: _, ...untagged } = row();
  expect(isBound(untagged, account, tag)).toBe(false);
  expect(isBound(row({ connectTag: hex(0xcd) }), account, tag)).toBe(false);
  expect(isBound(row({ account: hex(9) }), account, tag)).toBe(false);
  expect(
    isBound(
      row({ display: { appName: "app", method: "sign_event", eventKind: 1, summary: "x" } }),
      account,
      tag,
    ),
  ).toBe(false);
});

test("the next bound row is ready, unexpired, not settled, earliest deadline first", () => {
  const later = row({ job: hex(5), deadline: 3000 });
  const earlier = row({ job: hex(6), deadline: 1500 });
  const { connectTag: _, ...untagged } = row({ job: hex(7), deadline: 1100 });
  const rows = [
    later,
    untagged,
    row({ job: hex(8), deadline: 1000, connectTag: hex(0xcd) }),
    earlier,
  ];
  expect(nextBound(rows, account, tag, 1000, new Set())?.job).toBe(hex(6));
  expect(nextBound(rows, account, tag, 1000, new Set([hex(6)]))?.job).toBe(hex(5));
  expect(nextBound(rows, account, tag, 1500, new Set())?.job).toBe(hex(5));
  expect(nextBound([row({ phase: "submitted" })], account, tag, 1000, new Set())).toBeUndefined();
  expect(nextBound([untagged], account, tag, 1000, new Set())).toBeUndefined();
});

const pending: ApprovalPending = {
  kind: "approval_pending",
  jobId: job,
  approvalFence: 2,
  client,
  requestId: "r",
  requestHash: hex(5),
  display,
  displayHash: displayHash(display),
  expiryResponseEventId: hex(6),
  validUntilMax: 4000,
};
const choice = (action: ApprovalChoice["action"]): ApprovalChoice => ({
  kind: "approval_choice",
  jobId: job,
  approvalFence: 2,
  client,
  requestId: "r",
  requestHash: hex(5),
  displayHash: displayHash(display),
  pendingSeq: 2,
  pendingAuthor: device,
  action,
  ...(action === "deny" ? {} : { template: "minimal" as const }),
});
const source = {
  jobId: job,
  approvalFence: 2,
  pendingSeq: 2,
  pendingAuthor: device,
  choiceSeq: 3,
  choiceAuthor: device,
};
const allow = {
  kind: "decision",
  client,
  requestId: "r",
  requestHash: hex(5),
  jobId: job,
  decision: { kind: "allow" },
  effect: { kind: "connect", permissionsV2: { signKinds: [], crypto: [] } },
  consumeSecret: secret,
  approvalSource: source,
} as LogDecision & { kind: "decision" };
const deny = {
  kind: "decision",
  client,
  requestId: "r",
  requestHash: hex(5),
  jobId: job,
  decision: { kind: "deny", reason: "approval_denied" },
  approvalSource: source,
} as LogDecision & { kind: "decision" };
const history: HistoryCandidate = {
  kind: "job_history",
  jobId: job,
  executionFence: 3,
  responseEventId: hex(10),
  jobDeadline: 5000,
  client,
  display,
  mode: "manual",
  result: "ok",
};
const done: JobOutcome = {
  job_id: job,
  state: "completed",
  response_event_id: hex(10),
  response_fence: 3,
  session_applied: true,
};

/**
 * A snapshot shaped the way `DevicePermissionLog.catchUp()` builds it (`sync/log.ts`): the signed records folded in log
 * order (`applyRecord`, version 2), and each request shown with its original decision passed through `withoutSecret`
 * and only the `consumedSecret` flag kept. t436: the result must hold on this shape, not on a decision that still
 * carries the secret. The real `catchUp()` is exercised in `crypto-interop/test/shared-worker-e2e.test.ts`.
 */
function folded({
  decision = allow,
  result = "ok",
  issued = [secret],
}: {
  decision?: LogDecision & { kind: "decision" };
  result?: HistoryCandidate["result"];
  issued?: string[];
} = {}): PermissionSnapshot {
  const state = emptyState();
  for (const value of issued) applyRecord(state, { kind: "issue_secret", secret: value }, 1, 100);
  const action = decision.decision.kind === "deny" ? "deny" : "once";
  applyRecord(state, pending, 2, 100, device, 2);
  applyRecord(state, choice(action), 3, 110, device, 2);
  applyRecord(state, decision, 4, 120, device, 2);
  applyRecord(state, { ...history, result }, 5, 200, device, 2);
  const view = (who: string, id: string) => {
    const found = currentRequest(state, { client: who, requestId: id });
    assert(found !== undefined);
    return structuredClone({
      original: withoutSecret(found.original),
      currentJobId: found.currentJobId,
      previousJobIds: found.previousJobIds,
      ...(found.consumedSecret === undefined ? {} : { consumedSecret: found.consumedSecret }),
      narrowed: false,
    });
  };
  return {
    secrets: new Set(state.secrets),
    shared: structuredClone(state.shared),
    currentRequest: view,
  } as unknown as PermissionSnapshot;
}

const bound = { job, fence: 2 };

test("t436: the real snapshot keeps no secret, and a connect that spent this sheet's secret is connected", () => {
  const snapshot = folded();
  const request = snapshot.currentRequest(client, "r");
  // What the gate saw: the snapshot's decision has no `consumeSecret`, only `consumedSecret: true`.
  expect(request?.original).not.toHaveProperty("consumeSecret");
  expect(JSON.stringify(request)).not.toContain(secret);
  expect(request?.consumedSecret).toBe(true);
  expect(snapshot.secrets.has(secret)).toBe(false);
  expect(connectResult(snapshot, done, bound, secret)).toEqual({ kind: "connected" });
});

test("connected only from an allow that spent a secret at this fence, this secret spent, and a successful answer", () => {
  expect(connectResult(folded(), { ...done, state: "closed" }, bound, secret).kind).toBe("unknown");
  expect(connectResult(folded(), done, { job, fence: 1 }, secret).kind).toBe("unknown");
  expect(connectResult(folded(), done, { job: hex(12), fence: 2 }, secret).kind).toBe("unknown");
  // The decision spent another secret: the log still lists this sheet's secret.
  const other = folded({
    decision: { ...allow, consumeSecret: "another-secret" },
    issued: [secret, "another-secret"],
  });
  expect(other.secrets.has(secret)).toBe(true);
  expect(connectResult(other, done, bound, secret).kind).toBe("unknown");
  // An allow that consumed no secret does not say this URI was used.
  const unconsumed = { ...allow };
  delete (unconsumed as { consumeSecret?: unknown }).consumeSecret;
  expect(
    connectResult(folded({ decision: unconsumed, issued: [] }), done, bound, secret).kind,
  ).toBe("unknown");
  expect(connectResult(folded({ result: "error" }), done, bound, secret).kind).toBe("unknown");
  expect(connectResult(folded(), { ...done, response_event_id: hex(11) }, bound, secret).kind).toBe(
    "unknown",
  );
  // A shown decision for another job is not this approval's.
  const real = folded();
  const view = real.currentRequest(client, "r");
  assert(view !== undefined);
  const moved = {
    ...real,
    currentRequest: () => ({ ...view, original: { ...view.original, jobId: hex(12) } }),
  } as PermissionSnapshot;
  expect(connectResult(moved, done, bound, secret).kind).toBe("unknown");
});

test("denied comes from the deny of this approval; the secret is unspent only when the log lists it", () => {
  expect(connectResult(folded({ decision: deny }), done, bound, secret)).toEqual({
    kind: "denied",
    unspent: true,
  });
  expect(connectResult(folded({ decision: deny, issued: [] }), done, bound, secret)).toEqual({
    kind: "denied",
    unspent: false,
  });
});

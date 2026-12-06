/* oxlint-disable typescript/no-unsafe-type-assertion -- a snapshot with only the fields the result reads */
// t418: the rules of the connect sheet's inline approval (docs/ui-sheets.md 4.5).
import type { JobOutcome } from "@rime/api-types";
import { expect, test } from "vite-plus/test";
import { hex } from "../storage/test-support.ts";
import { approvalKey, emptySharedState, historyKey } from "../sync/shared-state.ts";
import type { ApprovalPending, HistoryCandidate } from "../sync/shared-types.ts";
import { displayHash } from "../sync/shared-wire.ts";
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
const source = {
  jobId: job,
  approvalFence: 2,
  pendingSeq: 1,
  pendingAuthor: device,
  choiceSeq: 2,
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

function snapshot({
  decision = allow,
  result = "ok",
  secrets = [],
  withPending = true,
}: {
  decision?: LogDecision & { kind: "decision" };
  result?: HistoryCandidate["result"];
  secrets?: string[];
  withPending?: boolean;
} = {}): PermissionSnapshot {
  const shared = emptySharedState();
  if (withPending)
    shared.pendingApprovals.set(approvalKey(pending), {
      author: device,
      originSeq: 1,
      createdAt: 100,
      record: pending,
    });
  const record = { ...history, result };
  shared.historyCandidates.set(historyKey(record), {
    author: device,
    originSeq: 3,
    createdAt: 200,
    record,
  });
  return {
    secrets: new Set(secrets),
    shared,
    currentRequest: (who: string, id: string) =>
      who === client && id === "r"
        ? { original: decision, currentJobId: job, previousJobIds: [], narrowed: false }
        : undefined,
  } as unknown as PermissionSnapshot;
}

const bound = { job, fence: 2 };

test("connected only from an allow that spent this secret at this fence and a successful answer", () => {
  expect(connectResult(snapshot(), done, bound, secret)).toEqual({ kind: "connected" });
  // Each missing fact leaves the result unattributed.
  expect(connectResult(snapshot(), { ...done, state: "closed" }, bound, secret).kind).toBe(
    "unknown",
  );
  expect(connectResult(snapshot(), done, { job, fence: 1 }, secret).kind).toBe("unknown");
  expect(connectResult(snapshot(), done, bound, "another-secret").kind).toBe("unknown");
  expect(connectResult(snapshot({ secrets: [secret] }), done, bound, secret).kind).toBe("unknown");
  expect(connectResult(snapshot({ result: "error" }), done, bound, secret).kind).toBe("unknown");
  expect(connectResult(snapshot({ withPending: false }), done, bound, secret).kind).toBe("unknown");
  expect(
    connectResult(snapshot(), { ...done, response_event_id: hex(11) }, bound, secret).kind,
  ).toBe("unknown");
  expect(
    connectResult(
      snapshot({ decision: { ...allow, approvalSource: { ...source, approvalFence: 1 } } }),
      done,
      bound,
      secret,
    ).kind,
  ).toBe("unknown");
  expect(
    connectResult(snapshot({ decision: { ...allow, jobId: hex(12) } }), done, bound, secret).kind,
  ).toBe("unknown");
});

test("denied comes from the deny of this approval; the secret is unspent only when the log lists it", () => {
  const deny = {
    ...allow,
    decision: { kind: "deny", reason: "approval_denied" },
  } as unknown as LogDecision & { kind: "decision" };
  delete (deny as { effect?: unknown }).effect;
  delete (deny as { consumeSecret?: unknown }).consumeSecret;
  expect(
    connectResult(snapshot({ decision: deny, secrets: [secret] }), done, bound, secret),
  ).toEqual({ kind: "denied", unspent: true });
  expect(connectResult(snapshot({ decision: deny }), done, bound, secret)).toEqual({
    kind: "denied",
    unspent: false,
  });
});

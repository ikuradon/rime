import { describe, expect, test } from "vite-plus/test";
import { accountId, jobId, request } from "./confirm-support.ts";
import {
  confirmUrl,
  confirmationTarget,
  parseAccountMessage,
  parseApprovalMessage,
  parseConfirmQuery,
} from "./confirm-contract.ts";

const ids = { accountId, jobId };
const big = (size: number) => ({
  ...request,
  request: {
    metadata: { name: "a".repeat(size), url: "u".repeat(size), image: null },
    requestedPermissions: "p".repeat(size),
  },
});

describe("the notification URL", () => {
  test("round-trips, and bad queries are refused", () => {
    const url = new URL(confirmUrl(accountId, jobId, 2000), "https://rime.example");
    expect(url.pathname).toBe("/confirm");
    expect(parseConfirmQuery(url.searchParams)).toEqual({ accountId, jobId, deadline: 2000 });
    expect(parseConfirmQuery(new URLSearchParams({ account: "x", job: jobId }))).toBeNull();
  });

  test.each(["2000%EF%BB%BF", "2000%0A", "0x10", "2e3", "0", "9007199254740992"])(
    "rejects a non-decimal or invalid deadline in a confirmation link (%s)",
    (deadline) => {
      const path = `/confirm?account=${accountId}&job=${jobId}&deadline=${deadline}`;
      expect(confirmationTarget(path, "https://rime.example")).toBeNull();
    },
  );
});

describe("approval messages from the SW", () => {
  test("attempt is required on pending, accepted and released; closed takes decided or expired only", () => {
    expect(
      parseApprovalMessage({ type: "approval.pending", request, attempt: "a" }, ids),
    ).toMatchObject({
      attempt: "a",
    });
    expect(parseApprovalMessage({ type: "approval.pending", request }, ids)).toBeNull();
    expect(parseApprovalMessage({ type: "approval.accepted", ...ids }, ids)).toBeNull();
    expect(
      parseApprovalMessage({ type: "approval.released", ...ids, attempt: "" }, ids),
    ).toBeNull();
    expect(parseApprovalMessage({ type: "approval.released", ...ids, attempt: "a" }, ids)).toEqual({
      type: "approval.released",
      ...ids,
      attempt: "a",
    });
    expect(
      parseApprovalMessage({ type: "approval.closed", ...ids, reason: "decided" }, ids),
    ).toMatchObject({
      reason: "decided",
    });
    expect(
      parseApprovalMessage({ type: "approval.closed", ...ids, reason: "unknown" }, ids),
    ).toBeNull();
  });
});

describe("malformed approval messages", () => {
  test("other jobs, incomplete or malformed bodies are ignored", () => {
    const other = { accountId, jobId: "dd".repeat(32) };
    expect(
      parseApprovalMessage({ type: "approval.released", ...other, attempt: "a" }, ids),
    ).toBeNull();
    expect(
      parseApprovalMessage(
        { type: "approval.pending", request: { accountId, jobId }, attempt: "a" },
        ids,
      ),
    ).toBeNull();
    expect(
      parseApprovalMessage(
        { type: "approval.pending", request: { ...request, client: "x" }, attempt: "a" },
        ids,
      ),
    ).toBeNull();
    expect(parseApprovalMessage("text", ids)).toBeNull();
    expect(parseApprovalMessage(null, ids)).toBeNull();
  });

  test("strings up to 4096 bytes (the signer's range) are accepted, 4097 refused", () => {
    expect(
      parseApprovalMessage({ type: "approval.pending", request: big(4096), attempt: "a" }, ids),
    ).not.toBeNull();
    expect(
      parseApprovalMessage({ type: "approval.pending", request: big(4097), attempt: "a" }, ids),
    ).toBeNull();
  });
});

describe("account notices", () => {
  test("only the known types pass", () => {
    expect(parseAccountMessage({ type: "enrollment" })).toEqual({ type: "enrollment" });
    expect(parseAccountMessage({ type: "bogus" })).toBeNull();
    expect(parseAccountMessage(null)).toBeNull();
  });
});

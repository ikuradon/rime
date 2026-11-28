import { expect, test } from "vite-plus/test";
import type {
  ApprovalDisplay,
  ConfirmedHistory,
  HistoryCandidate,
  SharedState,
} from "../sync/shared-types.ts";
import { emptySharedState } from "../sync/shared-state.ts";
import { HISTORY_HOURS, historyView, whatText } from "./history-view.ts";

const id = (n: number): string => n.toString(16).padStart(64, "0");
const NOW = 1_790_000_000;
const display = (extra: Partial<ApprovalDisplay> = {}): ApprovalDisplay => ({
  appName: "x",
  method: "sign_event",
  eventKind: 7,
  clientMetadata: { name: "Example Notes", host: "notes.example" },
  ...extra,
});
function history(
  jobId: number,
  mode: HistoryCandidate["mode"],
  result: HistoryCandidate["result"],
  at: number,
  shown = display(),
): ConfirmedHistory {
  return {
    record: {
      kind: "job_history",
      jobId: id(jobId),
      executionFence: 1,
      responseEventId: id(0xe0 + jobId),
      jobDeadline: at + 60,
      client: id(0xc1),
      display: shown,
      mode,
      result,
    },
    originSeq: jobId,
    author: id(1),
    createdAt: at,
    occurredAt: at,
    sessionApplied: false,
  };
}
const withHistory = (...rows: ConfirmedHistory[]): SharedState => {
  const shared = emptySharedState();
  for (const [index, row] of rows.entries()) shared.history.set(id(index + 1), row);
  return shared;
};

test("sorts confirmed rows newest first and labels automatic, confirmed, denied and replayed", () => {
  const view = historyView(
    withHistory(
      history(1, "automatic", "ok", NOW - 300),
      history(2, "manual", "ok", NOW - 200),
      history(3, "manual", "denied", NOW - 100),
      history(4, "replay", "ok", NOW - 50),
      history(5, "manual", "error", NOW - 400),
    ),
    NOW,
  );
  expect(view.rows.map((row) => [row.kind, row.what])).toEqual([
    ["replay", "リアクション"],
    ["denied", "リアクション"],
    ["manual", "リアクション"],
    ["automatic", "リアクション"],
    ["failed", "リアクション"],
  ]);
  expect(view.rows[0]?.note).toBe("同じ応答をもう一度送りました");
  expect(view.rows[1]?.note).toBe("要求を拒否しました（アプリにはエラーが返りました）");
  expect(view.rows[1]?.note).not.toContain("応答しませんでした");
});

test("an approval that ran out is an expired row, not a success", () => {
  const shared = emptySharedState();
  shared.history.set(id(9), {
    record: {
      kind: "approval_pending",
      client: id(0xc1),
      requestId: id(1),
      requestHash: id(2),
      jobId: id(9),
      approvalFence: 1,
      display: display(),
      displayHash: id(3),
      expiryResponseEventId: id(4),
      validUntilMax: NOW - 10,
    },
    originSeq: 1,
    author: id(1),
    createdAt: NOW - 100,
    occurredAt: NOW - 10,
    sessionApplied: false,
  });
  const [row] = historyView(shared, NOW).rows;
  expect(row?.kind).toBe("expired");
  expect(row?.note).toContain("署名はしていません");
});

test("a waiting approval is listed apart and never counted in the rows", () => {
  const shared = emptySharedState();
  const pending = (job: number, until: number) => ({
    record: {
      kind: "approval_pending" as const,
      client: id(0xc1),
      requestId: id(job),
      requestHash: id(2),
      jobId: id(job),
      approvalFence: 1,
      display: display({ method: "nip44_encrypt", recipient: "other" }),
      displayHash: id(3),
      expiryResponseEventId: id(4),
      validUntilMax: until,
    },
    originSeq: job,
    author: id(1),
    createdAt: NOW - 20,
  });
  shared.pendingApprovals.set(`${id(1)}:1`, pending(1, NOW + 48));
  shared.pendingApprovals.set(`${id(2)}:1`, pending(2, NOW - 1));
  const view = historyView(shared, NOW);
  expect(view.rows).toEqual([]);
  expect(view.pending.map((row) => [row.what, row.deadline])).toEqual([["DM の暗号化", NOW + 48]]);
});

test("an app's claimed name is cleaned; no name means only the key is shown", () => {
  const view = historyView(
    withHistory(
      history(
        1,
        "automatic",
        "ok",
        NOW - 1,
        display({ clientMetadata: { name: "A‮B", host: null } }),
      ),
      history(2, "automatic", "ok", NOW - 2, display({ clientMetadata: null })),
    ),
    NOW,
  );
  expect(view.rows.map((row) => row.app.name)).toEqual(["AB", null]);
});

test("describes the operation in plain words", () => {
  expect(whatText({ appName: "x", method: "connect" })).toMatchObject({
    what: "接続",
  });
  expect(whatText(display({ method: "nip44_decrypt" }))).toMatchObject({ what: "復号" });
  expect(whatText(display({ method: "nip04_encrypt", recipient: "self" })).note).toBe(
    "暗号化 · 自分宛て",
  );
  expect(whatText(display({ method: "mystery" })).what).toBe("要求");
  expect(whatText(display({ eventKind: 99_999 })).what).toBe("未登録の種類");
  expect(HISTORY_HOURS).toBe(24);
});

test("a state without shared records gives an empty view", () => {
  expect(historyView(undefined, NOW)).toEqual({ pending: [], rows: [] });
});

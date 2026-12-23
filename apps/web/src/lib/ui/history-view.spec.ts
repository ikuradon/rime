import { expect, test } from "vite-plus/test";
import type { JobOutcome } from "@rime/api-types";
import type {
  ApprovalDisplay,
  ConfirmedHistory,
  HistoryCandidate,
  Positioned,
  SharedState,
} from "../sync/shared-types.ts";
import { emptySharedState } from "../sync/shared-state.ts";
import { HISTORY_HOURS, historyView, unconfirmedJobs, whatText } from "./history-view.ts";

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
): ConfirmedHistory & Positioned<HistoryCandidate> {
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

const pendingState = (): SharedState => {
  const shared = emptySharedState();
  for (const job of [1, 2])
    shared.pendingApprovals.set(`${id(job)}:1`, {
      record: {
        kind: "approval_pending",
        client: id(0xc1),
        requestId: id(job),
        requestHash: id(2),
        jobId: id(job),
        approvalFence: 1,
        display: display({ method: "nip44_encrypt", recipient: "other" }),
        displayHash: id(3),
        expiryResponseEventId: id(4),
        validUntilMax: NOW + 3000,
      },
      originSeq: job,
      author: id(1),
      createdAt: NOW - 20,
    });
  return shared;
};
const answers = (...outcomes: Omit<JobOutcome, "session_applied">[]) =>
  new Map(outcomes.map((row) => [row.job_id, { ...row, session_applied: false }]));

const wait = (job: number, deadline: number) =>
  ({ job_id: id(job), state: "awaiting_approval", approval: { fence: 1, deadline } }) as const;

test("a waiting approval is listed apart, by the server's word and deadline, and never counted", () => {
  const shared = pendingState();
  const view = historyView(shared, NOW, answers(wait(1, NOW + 40), wait(2, NOW)));
  expect(view.rows).toEqual([]);
  // The log only knows an upper bound of the deadline, and not whether anybody has answered.
  expect(view.pending.map((row) => [row.what, row.deadline])).toEqual([["DM の暗号化", NOW + 40]]);
  expect(historyView(shared, NOW).pending).toEqual([]);
});

test("an approval that ran out does not say that nobody answered if somebody did", () => {
  const shared = pendingState();
  shared.choices.set(`${id(2)}:1`, {
    record: {
      kind: "approval_choice",
      jobId: id(2),
      approvalFence: 1,
      displayHash: id(3),
      client: id(0xc1),
      requestHash: id(2),
      requestId: id(2),
      pendingSeq: 2,
      pendingAuthor: id(1),
      action: "once",
    },
    originSeq: 3,
    author: id(1),
    createdAt: NOW - 10,
  });
  const expired = (job: number) =>
    ({
      job_id: id(job),
      state: "expired_with_response",
      approval_deadline: NOW - job,
      response_fence: 1,
      response_event_id: id(4),
    }) as const;
  const view = historyView(shared, NOW, answers(expired(1), expired(2)));
  expect(view.pending).toEqual([]);
  expect(view.rows.map(({ kind, note }) => [kind, note])).toEqual([
    ["expired", "確認されないまま期限が切れました。暗号化はしていません。"],
    ["expired", "判断を処理し終える前に期限が切れました。暗号化した内容は届けていません。"],
  ]);
});

test("a handled request is listed only if the server took this very response", () => {
  const shared = emptySharedState();
  const add = (job: number, at: number) => {
    shared.historyCandidates.set(`${job}`, history(job, "automatic", "ok", at));
  };
  add(1, NOW - 10);
  add(2, NOW - 20);
  add(3, NOW - 30);
  add(4, NOW - HISTORY_HOURS * 3600 - 1);
  const completed = (job: number, response: number) =>
    ({
      job_id: id(job),
      state: "completed",
      response_fence: 1,
      response_event_id: id(response),
    }) as const;
  const outcomes = answers(completed(1, 0xe1), completed(2, 0xff));
  expect(historyView(shared, NOW, outcomes).rows.map((row) => row.id)).toEqual([id(1)]);
  // Newest first, and nothing older than the page shows.
  expect(unconfirmedJobs(shared, NOW)).toEqual([id(1), id(2), id(3)]);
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

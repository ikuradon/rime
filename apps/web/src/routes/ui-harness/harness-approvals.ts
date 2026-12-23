/* oxlint-disable typescript/no-unsafe-type-assertion -- 試しの記録は、確認ページが読む項目だけを持つ */
/**
 * R1d-2 本体の試し（`e2e/approval-poll.spec.ts`）。版 2 の作り物のアカウント（`approvals: true`）の承認待ちの箱に、
 * SW の push が保存したのと同じ形の行を試験が置く（試験が IndexedDB に直接書く）。SW の知らせ（BroadcastChannel・
 * postMessage）は送らない（iPhone で push の中の配送が届かなかった形）。照合（outcome）は、箱の行に合う
 * 「承認待ち」を返す。`VITE_RIME_UI_HARNESS=1` のビルドだけに入る。
 */
import type { JobOutcome } from "@rime/api-types";
import type { DbSource } from "../../lib/storage/index.ts";
import { approvals } from "../../lib/ui/sheet/auto-navigation.svelte.ts";
import type { PermissionLog } from "../../lib/sync/index.ts";
import { emptySharedState, historyKey } from "../../lib/sync/shared-state.ts";
import { SharedMailbox } from "../../lib/worker/shared-mailbox.ts";
import { harnessHooks } from "./harness-state.svelte.ts";

let outcomes = 0;
/**
 * 試験が決めたジョブの答え（接続のシートの中の承認。docs/ui-sheets.md 4.5）。SW の代わりに、判断の後の状態
 * （`awaiting_approval` のまま・`completed`・`expired_with_response`・`closed`）を試験が置く。
 */
const fixed = new Map<string, JobOutcome>();
/** 試験が決めた、ジョブの照合の答えを遅らせる時間（ミリ秒）。 */
const delays = new Map<string, number>();

/** 試験が置く権限の記録: 依頼の受付の時刻（承認待ちの行）と、終わった依頼の履歴。 */
const shared = emptySharedState();

export function harnessApprovalLog(): PermissionLog {
  return {
    catchUp: () => Promise.resolve({ result: "current", snapshot: { shared, pending: new Map() } }),
  } as unknown as PermissionLog;
}

/** 作り物の API の要求。`GET /v1/jobs/<job>/outcome` だけに、箱の行に合う答えを返す。 */
export function harnessApprovalRequest(
  db: DbSource,
  account: string,
  device: string,
): (method: string, path: string) => Promise<JobOutcome> {
  const mailbox = new SharedMailbox(db);
  return async (method, path) => {
    const job = /^\/v1\/jobs\/([0-9a-f]{64})\/outcome$/u.exec(path)?.[1];
    if (method !== "GET" || job === undefined) throw new Error("ui-harness: no server");
    outcomes += 1;
    const answer = fixed.get(job);
    if (answer !== undefined) return answer;
    const delay = delays.get(job);
    if (delay !== undefined)
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delay);
      });
    const row = await mailbox.read({ account, device, job });
    if (row?.phase !== "ready") throw new Error("ui-harness: no approval");
    return {
      state: "awaiting_approval",
      job_id: job,
      approval: { fence: row.fence, deadline: row.deadline },
      session_applied: false,
    };
  };
}

function installArrivalHooks(hooks: ReturnType<typeof harnessHooks>): void {
  hooks["delayOutcome"] = (job: string, ms: number) => {
    delays.set(job, ms);
  };
  /** 最初の待ちの記録: サーバが受けた時刻から数える上限（受付 + 120 + 3600）と、記録の署名の時刻。 */
  hooks["arrived"] = (job: string, receivedAgo: number, recordedAgo: number) => {
    const now = Math.floor(Date.now() / 1000);
    const record = {
      kind: "approval_pending",
      jobId: job,
      approvalFence: 1,
      validUntilMax: now - receivedAgo + 3720,
    };
    shared.pendingApprovals.set(job, {
      record,
      createdAt: now - recordedAgo,
    } as never);
  };
}

/** 試験の仕掛け: 照合の回数と、見張りが動いているか。 */
export function installApprovalHooks(): void {
  const hooks = harnessHooks();
  hooks["outcomeRequests"] = () => outcomes;
  hooks["setOutcome"] = (job: string, outcome: JobOutcome | null) => {
    if (outcome === null) fixed.delete(job);
    else fixed.set(job, outcome);
  };
  installArrivalHooks(hooks);
  /** 終わった依頼の答えと履歴を、サーバが選んだ応答として置く。 */
  hooks["end"] = (job: string, result: "ok" | "denied") => {
    const record = {
      kind: "job_history",
      jobId: job,
      executionFence: 1,
      responseEventId: "9".repeat(64),
      jobDeadline: 4_102_444_800,
      client: "d".repeat(64),
      display: { appName: "試しのアプリ", method: "connect" },
      mode: "manual",
      result,
    } as const;
    shared.historyCandidates.set(historyKey(record), {
      record,
      author: "1".repeat(64),
      originSeq: 1,
      createdAt: Math.floor(Date.now() / 1000),
    });
    fixed.set(job, {
      job_id: job,
      state: "completed",
      response_event_id: record.responseEventId,
      response_fence: 1,
      session_applied: false,
    });
  };
  hooks["watching"] = () => approvals.watching;
}

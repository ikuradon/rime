/**
 * R1d-2 本体の試し（`e2e/approval-poll.spec.ts`）。版 2 の作り物のアカウント（`approvals: true`）の承認待ちの箱に、
 * SW の push が保存したのと同じ形の行を試験が置く（試験が IndexedDB に直接書く）。SW の知らせ（BroadcastChannel・
 * postMessage）は送らない（iPhone で push の中の配送が届かなかった形）。照合（outcome）は、箱の行に合う
 * 「承認待ち」を返す。`VITE_RIME_UI_HARNESS=1` のビルドだけに入る。
 */
import type { JobOutcome } from "@rime/api-types";
import type { DbSource } from "../../lib/storage/index.ts";
import { approvals } from "../../lib/ui/sheet/auto-navigation.svelte.ts";
import { SharedMailbox } from "../../lib/worker/shared-mailbox.ts";
import { harnessHooks } from "./harness-state.svelte.ts";

let outcomes = 0;
/**
 * 試験が決めたジョブの答え（接続のシートの中の承認。docs/ui-sheets.md 4.5）。SW の代わりに、判断の後の状態
 * （`awaiting_approval` のまま・`completed`・`expired_with_response`・`closed`）を試験が置く。
 */
const fixed = new Map<string, JobOutcome>();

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

/** 試験の仕掛け: 照合の回数と、見張りが動いているか。 */
export function installApprovalHooks(): void {
  const hooks = harnessHooks();
  hooks["outcomeRequests"] = () => outcomes;
  hooks["setOutcome"] = (job: string, outcome: JobOutcome | null) => {
    if (outcome === null) fixed.delete(job);
    else fixed.set(job, outcome);
  };
  hooks["watching"] = () => approvals.watching;
}

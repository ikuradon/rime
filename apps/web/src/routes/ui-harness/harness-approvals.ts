/**
 * R1d-2 本体の試し（`e2e/approval-poll.spec.ts`）。版 2 の作り物のアカウント（`approvals: true`）の承認待ちの箱に、
 * SW の push が保存したのと同じ形の行を試験が置く。SW の知らせ（BroadcastChannel・postMessage）は送らない
 * （iPhone で push の中の配送が届かなかった形）。照合（outcome）は置いた行に合う「承認待ち」を返す。
 * `VITE_RIME_UI_HARNESS=1` のビルドだけに入る。
 */
import type { JobOutcome } from "@rime/api-types";
import { approvals } from "../../lib/ui/sheet/auto-navigation.svelte.ts";
import { DB_NAME, STORES } from "../../lib/storage/schema.ts";
import { harnessHooks } from "./harness-state.svelte.ts";

const ACCOUNT = "a".repeat(64);
/** 作り物のアカウントの端末の鍵（`harness-app.ts` の `self`）。 */
const DEVICE = "1".repeat(64);
/** 置いた行の期限（秒。2100 年）。 */
export const HARNESS_APPROVAL_DEADLINE = 4_102_444_800;

let outcomes = 0;

function store<T>(mode: IDBTransactionMode, use: (store: IDBObjectStore) => IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    const open = indexedDB.open(DB_NAME);
    open.addEventListener("error", () => {
      reject(open.error ?? new Error("open"));
    });
    open.addEventListener("success", () => {
      const db = open.result;
      const request = use(
        db.transaction(STORES.approvalMailbox, mode).objectStore(STORES.approvalMailbox),
      );
      request.addEventListener("success", () => {
        db.close();
        resolve(request.result);
      });
      request.addEventListener("error", () => {
        db.close();
        reject(request.error ?? new Error("request"));
      });
    });
  });
}

const key = (job: string) => ["shared", ACCOUNT, DEVICE, job];

function row(job: string, fence: number, phase: "ready" | "submitted") {
  return {
    account: ACCOUNT,
    device: DEVICE,
    job,
    fence,
    deadline: HARNESS_APPROVAL_DEADLINE,
    expiresAt: HARNESS_APPROVAL_DEADLINE,
    client: "d".repeat(64),
    digest: "e".repeat(64),
    display: { appName: "試しのアプリ", method: "connect" },
    phase,
  };
}

/** 作り物の API の要求。`GET /v1/jobs/<job>/outcome` だけに、置いた行に合う答えを返す。 */
export async function harnessApprovalRequest(method: string, path: string): Promise<JobOutcome> {
  const job = /^\/v1\/jobs\/([0-9a-f]{64})\/outcome$/u.exec(path)?.[1];
  if (method !== "GET" || job === undefined) throw new Error("ui-harness: no server");
  outcomes += 1;
  const saved: unknown = await store("readonly", (s) => s.get(key(job)));
  // 試験が置いた形（上の `row`）だけを読む。
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- 自分で書いた形
  const found = saved as ReturnType<typeof row> | undefined;
  if (found?.phase !== "ready") throw new Error("ui-harness: no approval");
  return {
    state: "awaiting_approval",
    job_id: job,
    approval: { fence: found.fence, deadline: found.deadline },
    session_applied: false,
  };
}

/** 試験の仕掛け: 行を置く・提出済みにする・消す、照合の回数を読む。 */
export function installApprovalHooks(): void {
  const hooks = harnessHooks();
  hooks["putApproval"] = (job: string, fence = 1) =>
    store("readwrite", (s) => s.put(row(job, fence, "ready"), key(job)));
  hooks["submitApproval"] = (job: string, fence = 1) =>
    store("readwrite", (s) => s.put(row(job, fence, "submitted"), key(job)));
  hooks["removeApproval"] = (job: string) => store("readwrite", (s) => s.delete(key(job)));
  hooks["outcomeRequests"] = () => outcomes;
  hooks["watching"] = () => approvals.watching;
}

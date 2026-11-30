/* oxlint-disable typescript/no-unsafe-type-assertion -- 試しのページだけの、照合の返事を試験が決めるアカウント */
/**
 * 自動遷移の通しの試し（docs/ui-sheets.md 6.3 の (a)〜(d)）。本物の見張り（`watchSharedApprovals`）を、ルートと
 * 同じ配線（`watchApprovalsForSheets`）で動かす。承認待ちは決まった一件、照合（outcome）の返事は試験が
 * `globalThis.rimeUiHarness.releaseOutcome()` で返す。`VITE_RIME_UI_HARNESS=1` のビルドだけに入る。
 */
import type { JobOutcome } from "@rime/api-types";
import { goto } from "$app/navigation";
import { resolve } from "$app/paths";
import { Connection } from "../../lib/storage/connection.ts";
import type { Account } from "../../lib/ui/account-flow.ts";
import { watchApprovalsForSheets } from "../../lib/ui/sheet/approval-watch.ts";
import type { SharedApprovalRow } from "../../lib/worker/shared-mailbox.ts";

const accountId = "a".repeat(64);
const device = "b".repeat(64);
const job = "c".repeat(64);
const deadline = 4102444800000;

export const watch = $state({ running: false, requests: 0 });

const row: SharedApprovalRow = {
  account: accountId,
  device,
  job,
  fence: 1,
  deadline,
  expiresAt: deadline,
  client: "d".repeat(64),
  digest: "e".repeat(64),
  display: { appName: "試しのアプリ", method: "connect" },
  phase: "ready",
};
const outcome: JobOutcome = {
  state: "awaiting_approval",
  job_id: job,
  approval: { fence: 1, deadline },
  session_applied: false,
};

export function startHarnessWatcher(): () => void {
  const gate = Promise.withResolvers<void>();
  Reflect.set(globalThis, "rimeUiHarness", {
    releaseOutcome: () => {
      gate.resolve();
    },
  });
  const request = async (): Promise<JobOutcome> => {
    watch.requests += 1;
    await gate.promise;
    return outcome;
  };
  const db = new Connection();
  const account = {
    accountId,
    key: { publicKey: device },
    rt: { db },
    api: { now: () => Date.now(), withSignal: () => ({ protocol: 2, request }) },
  } as unknown as Account;
  const watcher = watchApprovalsForSheets(
    account,
    (url) => {
      const target = new URL(url, location.origin);
      void goto(resolve(`/confirm?${target.searchParams.toString()}`));
    },
    () => {},
    { mailbox: { list: () => Promise.resolve([row]), read: () => Promise.resolve(row) } },
  );
  watch.running = true;
  return () => {
    watcher.stop();
    db.close();
    watch.running = false;
    watch.requests = 0;
  };
}

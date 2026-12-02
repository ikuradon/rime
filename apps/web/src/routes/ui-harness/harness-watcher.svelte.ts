/* oxlint-disable typescript/no-unsafe-type-assertion -- 試しのページだけの、照合の返事を試験が決めるアカウント */
/**
 * 自動遷移の通しの試し（docs/ui-sheets.md 6.3 の (a)〜(d)）。本物の見張り（`watchSharedApprovals`）を、ルートと
 * 同じ配線（`watchApprovalsForSheets`）で動かす。承認待ちは決まった一件、照合（outcome）の返事は試験が
 * `globalThis.rimeUiHarness.releaseOutcome()` で返す。`VITE_RIME_UI_HARNESS=1` のビルドだけに入る。
 * R1d-2 の診断の行（発見・帯・SW の実行の場の ID）も、本物と同じ部品で書く（`e2e/approval-diagnostics.spec.ts`）。
 */
import type { JobOutcome } from "@rime/api-types";
import { goto } from "$app/navigation";
import { resolve } from "$app/paths";
import { Connection } from "../../lib/storage/connection.ts";
import type { Account } from "../../lib/ui/account-flow.ts";
import { startApprovalPageDiagnostics } from "../../lib/ui/approval-diagnostics.ts";
import { watchApprovalsForSheets } from "../../lib/ui/sheet/approval-watch.ts";
import { WorkerDiagnostics } from "../../lib/worker/diagnostics.ts";
import type { SharedApprovalRow } from "../../lib/worker/shared-mailbox.ts";
import { harnessHooks } from "./harness-state.svelte.ts";

const accountId = "a".repeat(64);
const device = "b".repeat(64);
const job = "c".repeat(64);
const deadline = 4102444800000;

/**
 * `evaluated`: 照合の返事のあと、見張りが結果を評価した時点（`api.now()` を読んだ時点）のシートの制御の状態
 * （`busy`）。差し戻し 2 で、照合の完了が積み直しの最中（`restacking`）に入ったことを確かめる。
 */
export const watch = $state({ running: false, requests: 0, evaluated: "" });
let busyProbe: () => string = () => "";

export function observeBusy(probe: () => string): void {
  busyProbe = probe;
}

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

const harnessOptions = {
  mailbox: { list: () => Promise.resolve([row]), read: () => Promise.resolve(row) },
  // 試しのページ（`/ui-harness`）を、自動遷移のあるホームとして扱う。
  home: (pathname: string) => pathname === "/ui-harness",
};

export function startHarnessWatcher(): () => void {
  const gate = Promise.withResolvers<void>();
  let answered = false;
  harnessHooks()["releaseOutcome"] = () => {
    gate.resolve();
  };
  const request = async (): Promise<JobOutcome> => {
    watch.requests += 1;
    await gate.promise;
    answered = true;
    return outcome;
  };
  const now = (): number => {
    if (answered && watch.evaluated === "") watch.evaluated = busyProbe();
    return Date.now();
  };
  const db = new Connection();
  // 帯の表示とリンクの行（R1d-2 の診断）。ルートは版 2 のビルドだけで始めるので、試しの見張りが始める。
  const diagnostics = new WorkerDiagnostics(db);
  const stopDiagnostics = startApprovalPageDiagnostics(diagnostics);
  const account = {
    accountId,
    key: { publicKey: device },
    rt: { db },
    api: { now, withSignal: () => ({ protocol: 2, request }) },
  } as unknown as Account;
  const watcher = watchApprovalsForSheets(
    account,
    (url) => {
      const target = new URL(url, location.origin);
      void goto(resolve(`/confirm?${target.searchParams.toString()}`));
    },
    () => {},
    harnessOptions,
  );
  watch.running = true;
  return () => {
    watcher.stop();
    stopDiagnostics();
    // 帯の表示の終わりの行を書き終えてから閉じる。
    void diagnostics.flush().finally(() => {
      db.close();
    });
    watch.running = false;
    watch.requests = 0;
    watch.evaluated = "";
  };
}

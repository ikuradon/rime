import type { JobOutcome } from "@rime/api-types";
import { Jobs } from "../signer/jobs.ts";
import { openOutcome } from "../sync/reconcile.ts";
import type { SharedState } from "../sync/shared-types.ts";
import type { Account } from "./account-flow.ts";
import { readAuditFeed, type AuditFeed } from "./audit-feed.ts";
import { snapshotOf } from "./client-settings.ts";
import { heldFromPolicy, type HeldSecurity } from "./audit-view.ts";
import { historyView, unconfirmedJobs, type HistoryView } from "./history-view.ts";

/** 履歴の画面が読むもの。読むだけで、書き込み（暗号化ログへの追記、保存）はしない。 */
export interface HistoryLoad {
  sign: HistoryView;
  /** 端末の暗号化ログがすでに持つ、セキュリティの事実・欠落。 */
  held: HeldSecurity;
  /** 署名・暗号の履歴を記録する形式のアカウントか（旧形式は記録がない）。 */
  recorded: boolean;
  shared: SharedState | undefined;
}

/** 結果をサーバに尋ねたあとの、署名の履歴。 */
export interface CheckedHistory {
  sign: HistoryView;
  /** サーバの答えを得られなかった要求の数。 */
  unknown: number;
  /** まだ尋ねていない、古いほうの要求の数。 */
  rest: number;
}

/** 一度に尋ねる要求の数。続きは利用者が選んだときに読む。 */
export const HISTORY_PAGE = 50;
const PARALLEL = 6;
const CHECK_MS = 10_000;

type Reader = Pick<Account, "log" | "api">;

export async function loadHistory(account: Reader): Promise<HistoryLoad> {
  const snapshot = await snapshotOf(account.log);
  return {
    sign: historyView(snapshot.shared, account.api.now()),
    held: heldFromPolicy(snapshot.shared?.policy),
    recorded: snapshot.shared !== undefined,
    shared: snapshot.shared,
  };
}

/**
 * 端末の記録にある要求の結果を、新しいほうから `limit` 件までサーバに尋ねる。どちらにも何も書かない。
 * 答えは `answers` に残す。終わった要求の答えは変わらないので、読み直しでは尋ねない。
 * 承認待ちは期限があるので、答えが来るたびに `waiting` へ渡す（遅いほかの答えを待たせない）。
 */
export async function checkHistory(
  { api }: Pick<Account, "api">,
  shared: SharedState,
  limit: number,
  answers: Map<string, JobOutcome>,
  waiting: (sign: HistoryView) => void,
): Promise<CheckedHistory> {
  const jobs = new Jobs(api.withSignal(AbortSignal.timeout(CHECK_MS)));
  const all = unconfirmedJobs(shared, api.now());
  const asked = all.slice(0, limit);
  const queue = asked.filter((job) => !answers.has(job) || openOutcome(answers.get(job)));
  const ask = async () => {
    /* oxlint-disable eslint/no-await-in-loop -- each lane asks for one job at a time */
    for (let job = queue.shift(); job !== undefined; job = queue.shift()) {
      const outcome = await jobs.outcome(job).catch(() => null);
      if (outcome === null) answers.delete(job);
      else answers.set(job, outcome);
      if (openOutcome(outcome)) waiting(historyView(shared, api.now(), answers));
    }
    /* oxlint-enable eslint/no-await-in-loop */
  };
  await Promise.all(Array.from({ length: PARALLEL }, ask));
  return {
    sign: historyView(shared, api.now(), answers),
    unknown: asked.filter((job) => !answers.has(job)).length,
    rest: all.length - asked.length,
  };
}

/** サーバの監査フィードを `0` から読み切る（形・連番・順序を確かめる）。 */
export function loadSecurityFeed(account: Pick<Account, "api">): Promise<AuditFeed> {
  return readAuditFeed(account.api);
}

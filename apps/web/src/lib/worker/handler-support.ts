/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-assignment, typescript/no-unsafe-type-assertion -- 試験の環境を一か所で組む */
import type { PushMessage } from "@rime/api-types";
import type { PushResult } from "../signer/index.ts";
import type { AccountMessage, ApprovalMessage } from "../ui/confirm-contract.ts";
import type { NoticeSpec } from "./notice.ts";
import { PushHandler, type SessionHooks, type WorkerDeps, type WorkerSession } from "./handler.ts";

export const accountId = "aa".repeat(32);
export const jobId = "bb".repeat(32);
export const deviceKey = "dd".repeat(32);

export const job: PushMessage = {
  type: "job",
  job_id: jobId,
  account_id: accountId,
  deadline: 2000,
};

/** 試験用の SW の環境。通知・ロック・チャンネル・署名器を差し替える。 */
export function setup(
  options: {
    notificationFails?: boolean;
    locked?: boolean;
    session?: (hooks: SessionHooks) => Partial<WorkerSession> | null;
    now?: number;
    /** サーバの時刻で補正できていない（false）か。 */
    clockKnown?: boolean;
    /** 確認の通知（requireInteraction）の表示だけを、この Promise が解けるまで止める。 */
    holdAsk?: Promise<void>;
    mailbox?: WorkerDeps["approvalMailbox"];
    bindMailbox?: true;
    reserveUpdate?: WorkerDeps["reserveUpdate"];
    adopt?: WorkerDeps["adopt"];
  } = {},
) {
  const log: string[] = [];
  const shown: NoticeSpec[] = [];
  const closed: string[] = [];
  const approval: ApprovalMessage[] = [];
  const account: AccountMessage[] = [];
  const reports: string[] = [];
  const lockNames: string[] = [];
  const clock = { now: options.now ?? 1000 };
  let held = options.locked === true;
  let hooks: SessionHooks | undefined;
  const deps: WorkerDeps = {
    ...(options.mailbox === undefined ? {} : { approvalMailbox: options.mailbox }),
    ...(options.reserveUpdate === undefined ? {} : { reserveUpdate: options.reserveUpdate }),
    ...(options.adopt === undefined ? {} : { adopt: options.adopt }),
    open: async (given) => {
      hooks = given;
      log.push("open");
      if (options.bindMailbox === true && given.writer !== undefined)
        await options.mailbox?.bindJob(given.writer, accountId, given.signal);
      const made = options.session === undefined ? {} : options.session(given);
      if (made === null) return null;
      return {
        handlePush: (): Promise<PushResult> => Promise.resolve({ kind: "handled" }),
        applyRevoked: () => Promise.resolve("handled"),
        refreshDevices: () => Promise.resolve(),
        jobEnded: () => false,
        claimHeld: () => false,
        outcome: () => Promise.resolve("unknown"),
        close: () => {
          log.push("close");
        },
        ...made,
      };
    },
    notifier: {
      show: (spec) => {
        log.push("show");
        if (options.holdAsk !== undefined && spec.options.requireInteraction === true) {
          return options.holdAsk;
        }
        shown.push(spec);
        return options.notificationFails === true
          ? Promise.reject(new TypeError("no permission"))
          : Promise.resolve();
      },
      close: (tag) => {
        closed.push(tag);
        return Promise.resolve();
      },
    },
    approvalChannel: {
      postMessage: (message) => {
        log.push(`channel:${message.type}`);
        approval.push(message);
      },
    },
    accountChannel: { postMessage: (message) => void account.push(message) },
    locks: {
      request: async (name, _options, callback) => {
        lockNames.push(name);
        if (held) return callback(null);
        held = true;
        log.push("lock");
        try {
          return await callback({});
        } finally {
          held = options.locked === true;
          log.push("unlock");
        }
      },
    },
    now: () => clock.now,
    syncClock: () => Promise.resolve(options.clockKnown !== false),
    report: (where) => void reports.push(where),
  };
  const handler = new PushHandler(deps);
  return {
    handler,
    log,
    shown,
    closed,
    approval,
    account,
    reports,
    lockNames,
    hooks: () => hooks,
    clock,
    /** ロックが空いているか（locked: true の環境では常に他の側が持つ）。 */
    free: () => !held || options.locked === true,
  };
}

/** 直近の approval.pending の attempt を付けた decide（ページが今のフォームの attempt で送る形）。 */
export function decideFor(env: { approval: { type: string }[] }, approval: unknown) {
  const pending = env.approval.findLast((m) => m.type === "approval.pending") as
    | { attempt: string }
    | undefined;
  return {
    type: "approval.decide",
    accountId,
    jobId,
    attempt: pending?.attempt ?? "none",
    approval,
  };
}

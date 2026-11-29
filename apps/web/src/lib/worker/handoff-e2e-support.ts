/* oxlint-disable eslint/max-lines-per-function, eslint/no-promise-executor-return -- 同じ端末の二つの入口をつなぐ試験の環境 */
import type { Approval, ApprovalMessage, ApprovalRequest } from "../ui/confirm-contract.ts";
import { ConfirmController, type ConfirmDeps, type ConfirmState } from "../ui/confirm.ts";
import type { ApprovalMailbox } from "./approval-mailbox.ts";
import { PushHandler, type WorkerSession } from "./handler.ts";
import { accountId, jobId } from "./handler-support.ts";
import { SharedLocks } from "./handoff-e2e-locks.ts";
import { CountingServer } from "./handoff-e2e-server.ts";

export const notice = (deadline: number): ApprovalRequest => ({
  accountId,
  jobId,
  client: "cc".repeat(32),
  deadline,
  request: { metadata: null, requestedPermissions: null },
});

export interface SignerOptions {
  /** この signal が abort したらリースの終わり（待ちを抜けて release する）。 */
  leaseEnd?: AbortSignal;
  /** 判断を受け取った後、記録を送る前に止まる（ブラウザが SW を止めたときの模型）。一回だけ。 */
  hangAfterDecision?: boolean;
  /** 記録を送った後、complete の前に止まる。一回だけ。 */
  hangAfterRecord?: boolean;
  /** 最初の complete の応答が失われ、同じ本文を再送する（実 Jobs.complete と同じ）。 */
  loseFirstCompleteReply?: boolean;
  /** 二台の競合を試すときは、端末ごとに名前を指定してサーバを共有する。 */
  shared?: { device: string; server: CountingServer; clock: { now: number } };
  mailbox?: () => ApprovalMailbox;
  pageChannel?: ConfirmDeps["channel"];
}

const never = (): Promise<never> => new Promise<never>(() => {});

/**
 * SW の署名器の模型。サーバへの送信（claim・判断の記録・complete・release）を数える。
 * 同じジョブを再度処理するとき、すでに記録済みなら確認も記録もやり直さず complete だけ送る（保存済みの判断で続行）。
 */
export function signerOn(
  server: CountingServer,
  mode: "auto" | { askDeadline: number },
  options: SignerOptions = {},
) {
  return async (
    approve: (n: ApprovalRequest, s: AbortSignal) => Promise<Approval>,
    cancel: AbortSignal,
  ): Promise<"completed" | "ignored" | "released" | "held"> => {
    const claim = server.claim(options.shared?.clock.now ?? 0, options.shared?.device);
    if (claim !== "claimed") return claim === "held" ? "held" : "ignored";
    let approval: Approval | undefined;
    if (!server.recorded && mode !== "auto") {
      const wait = new AbortController();
      cancel.addEventListener("abort", () => {
        wait.abort();
      });
      options.leaseEnd?.addEventListener("abort", () => {
        wait.abort();
      });
      try {
        // 実際の署名器の ask と同じく、待ちの終わり（abort）で判断待ちを抜ける。
        approval = await Promise.race([
          approve(notice(mode.askDeadline), wait.signal),
          new Promise<never>((_resolve, reject) => {
            wait.signal.addEventListener("abort", () => {
              reject(new Error("wait ended"));
            });
          }),
        ]);
      } catch {
        server.releases += 1;
        return "released";
      }
      if (options.hangAfterDecision === true) {
        options.hangAfterDecision = false;
        return never();
      }
    }
    if (!server.recorded) server.record();
    if (options.hangAfterRecord === true) {
      options.hangAfterRecord = false;
      return never();
    }
    server.complete(approval);
    if (options.loseFirstCompleteReply === true) {
      options.loseFirstCompleteReply = false;
      server.complete();
    }
    return "completed";
  };
}

/** SW→ページの通知を、flush するまで遅らせられるチャネル。ページ→SW はすぐ届く。 */
export class DelayedChannel {
  private queue: ApprovalMessage[] = [];
  private listener: ((event: MessageEvent<unknown>) => void) | undefined;
  delayed = false;
  /** SW が止められた後: これ以降の SW の通知は届かない。 */
  dropped = false;
  readonly sentBySw: ApprovalMessage[] = [];
  toSw: (data: unknown) => void = () => {};

  /** SW 側 */
  sw = {
    postMessage: (message: ApprovalMessage): void => {
      this.sentBySw.push(message);
      if (this.dropped) return;
      if (this.delayed) this.queue.push(message);
      else this.deliver(message);
    },
  };

  /** ページ側 */
  readonly page = {
    postMessage: (message: ApprovalMessage): void => {
      this.toSw(message);
    },
    addEventListener: (
      _type: "message",
      listener: (event: MessageEvent<unknown>) => void,
    ): void => {
      this.listener = listener;
    },
    close: (): void => {
      this.listener = undefined;
    },
  };

  private deliver(message: ApprovalMessage): void {
    this.listener?.(new MessageEvent("message", { data: message }));
  }

  flush(): void {
    const pending = this.queue;
    this.queue = [];
    for (const message of pending) this.deliver(message);
  }
}

export interface Rig {
  clock: { now: number };
  locks: SharedLocks;
  server: CountingServer;
  channel: DelayedChannel;
  handler: PushHandler;
  restartSw(): void;
  /** ロックと SW→ページの通知の順序（log）での位置。 */
  log(entry: string): number;
  controller: ConfirmController;
  states: ConfirmState[];
  notifications: Set<string>;
  notificationLog: string[];
}

/**
 * 同じ端末の SW の PushHandler と確認ページの ConfirmController を、一つの Web Lock（SW だけが使う）・
 * 遅らせられるチャネル・手順を数えるサーバにつなぐ。ページはサーバに outcome の照会しか送れない（v2）。
 */
export function rig(sw: "auto" | { askDeadline: number }, swOptions: SignerOptions = {}): Rig {
  const clock = swOptions.shared?.clock ?? { now: 1000 };
  const locks = new SharedLocks();
  const server = swOptions.shared?.server ?? new CountingServer();
  const notifications = new Set<string>();
  const notificationLog: string[] = [];
  const channel = new DelayedChannel();
  const post = channel.sw.postMessage;
  channel.sw.postMessage = (message) => {
    locks.log.push(`msg:${message.type}`);
    post(message);
  };
  const swSigner = signerOn(server, sw, swOptions);
  const makeHandler = (): PushHandler => {
    const mailbox = swOptions.mailbox?.();
    const made = new PushHandler({
      open: async (hooks) => {
        if (mailbox !== undefined && hooks.writer !== undefined)
          await mailbox.bindJob(hooks.writer, accountId, hooks.signal);
        let held = false;
        const session: WorkerSession = {
          handlePush: async () => {
            const result = await swSigner(hooks.approve, hooks.signal);
            held = result === "held";
            return result === "completed"
              ? { kind: "completed", eventId: "e" }
              : { kind: result === "released" ? "released" : "ignored" };
          },
          jobEnded: () => server.completed,
          claimHeld: () => held,
          outcome: () => Promise.resolve(server.completed ? "completed" : "open"),
          applyRevoked: () => Promise.resolve("ignored"),
          refreshDevices: () => Promise.resolve(),
          close: () => {},
        };
        return session;
      },
      notifier: {
        show: (spec) => {
          notificationLog.push(spec.options.requireInteraction === true ? "ask" : "show");
          notifications.add(spec.options.tag ?? "");
          return Promise.resolve();
        },
        close: (tag) => {
          notificationLog.push("close");
          notifications.delete(tag);
          return Promise.resolve();
        },
      },
      approvalChannel: channel.sw,
      ...(mailbox === undefined ? {} : { approvalMailbox: mailbox }),
      accountChannel: { postMessage: () => {} },
      locks,
      now: () => clock.now,
      syncClock: () => Promise.resolve(true),
    });
    channel.toSw = (data) => {
      made.receiveApproval(data);
    };
    return made;
  };
  const states: ConfirmState[] = [];
  const controller = new ConfirmController(
    { accountId, jobId, deadline: 2000 },
    {
      channel: swOptions.pageChannel ?? channel.page,
      now: () => clock.now,
      outcome: () => {
        server.outcomeCalls += 1;
        return Promise.resolve(server.completed ? "completed" : "open");
      },
      pollMs: 1000,
      outcomeEverySec: 5,
      acceptWithinSec: 5,
    },
    (state) => {
      states.push(state);
    },
  );
  const value: Rig = {
    clock,
    locks,
    server,
    channel,
    handler: makeHandler(),
    controller,
    states,
    notifications,
    notificationLog,
    log: (entry) => locks.log.indexOf(entry),
    /** ブラウザが SW を止めて起こし直した（メモリの状態は失われる）。 */
    restartSw: () => {
      value.handler = makeHandler();
    },
  };
  return value;
}

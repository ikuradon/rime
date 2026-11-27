/* oxlint-disable eslint/max-lines-per-function, eslint/no-promise-executor-return -- 同じ端末の二つの入口をつなぐ試験の環境 */
import type { Approval, ApprovalMessage, ApprovalRequest } from "../ui/confirm-contract.ts";
import { ConfirmController, type ConfirmState } from "../ui/confirm.ts";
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

/**
 * SW とページが共通に使う署名器の模型。サーバへの送信（claim・判断の記録・complete・release）を数える。
 * ask しない（自動の判断）ときは approve を呼ばずに記録して complete する。
 */
export interface SignerOptions {
  /** この signal が abort したらリースの終わり（待ちを抜けて release する）。 */
  leaseEnd?: AbortSignal;
  /** 判断を受け取った後、記録を送る前に止まる（ブラウザが SW を止めたときの模型）。 */
  hangAfterDecision?: boolean;
}

export function signerOn(
  server: CountingServer,
  mode: "auto" | { askDeadline: number },
  options: SignerOptions = {},
) {
  return async (
    approve: (n: ApprovalRequest, s: AbortSignal) => Promise<Approval>,
    cancel: AbortSignal,
  ): Promise<"completed" | "ignored" | "released"> => {
    if (server.closed) {
      server.claim();
      return "ignored";
    }
    server.claim();
    if (mode !== "auto") {
      const wait = new AbortController();
      cancel.addEventListener("abort", () => {
        wait.abort();
      });
      options.leaseEnd?.addEventListener("abort", () => {
        wait.abort();
      });
      try {
        // 実際の署名器の ask と同じく、待ちの終わり（abort）で判断待ちを抜ける。
        await Promise.race([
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
        await new Promise<never>(() => {});
      }
    }
    return server.finishWith();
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
  readonly sw = {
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
  controller: ConfirmController;
  states: ConfirmState[];
  shown: string[];
}

/** 同じ端末の SW の PushHandler とページの ConfirmController を、一つのロック・チャネル・サーバにつなぐ。 */
export function rig(
  sw: "auto" | { askDeadline: number },
  page: "auto" | { askDeadline: number },
  swOptions: SignerOptions = {},
): Rig {
  const clock = { now: 1000 };
  const locks = new SharedLocks();
  const server = new CountingServer();
  const channel = new DelayedChannel();
  const shown: string[] = [];
  const swSigner = signerOn(server, sw, swOptions);
  const makeHandler = (): PushHandler => {
    const made = new PushHandler({
      open: (hooks) =>
        Promise.resolve<WorkerSession>({
          handlePush: async () => {
            const result = await swSigner(hooks.approve, hooks.signal);
            return result === "completed"
              ? { kind: "completed", eventId: "e" }
              : { kind: result === "ignored" ? "ignored" : "released" };
          },
          jobEnded: () => server.closed,
          applyRevoked: () => Promise.resolve("ignored"),
          refreshDevices: () => Promise.resolve(),
          close: () => {},
        }),
      notifier: {
        show: (spec) => {
          shown.push(String(spec.options.body));
          return Promise.resolve();
        },
        close: () => Promise.resolve(),
      },
      approvalChannel: channel.sw,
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
  const handler = makeHandler();
  const states: ConfirmState[] = [];
  const pageSigner = signerOn(server, page);
  const controller = new ConfirmController(
    { accountId, jobId, deadline: 2000 },
    {
      channel: channel.page,
      locks: {
        request: (name, options, callback) => locks.request(name, options, callback),
      },
      now: () => clock.now,
      takeOver: async (approve, cancel) => {
        const result = await pageSigner(approve, cancel);
        return result;
      },
      pollMs: 1000,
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
    handler,
    controller,
    states,
    shown,
    /** ブラウザが SW を止めて起こし直した（メモリの状態は失われる）。 */
    restartSw: () => {
      value.handler = makeHandler();
    },
  };
  return value;
}

import type { ApprovalMessage, ApprovalRequest } from "./confirm-contract.ts";
import { ConfirmController, type ConfirmDeps, type ConfirmState } from "./confirm.ts";

export const accountId = "aa".repeat(32);
export const jobId = "bb".repeat(32);
export const request: ApprovalRequest = {
  accountId,
  jobId,
  client: "cc".repeat(32),
  deadline: 2000,
  request: { metadata: { name: "App", url: null, image: null }, requestedPermissions: null },
};

export class FakeChannel {
  readonly sent: ApprovalMessage[] = [];
  closed = false;
  private listener: ((event: MessageEvent<unknown>) => void) | undefined;

  postMessage(message: ApprovalMessage): void {
    this.sent.push(message);
  }

  addEventListener(_type: "message", listener: (event: MessageEvent<unknown>) => void): void {
    this.listener = listener;
  }

  close(): void {
    this.closed = true;
    this.listener = undefined;
  }

  emit(message: ApprovalMessage): void {
    this.emitRaw(message);
  }

  /** 契約外のデータも流せる。 */
  emitRaw(data: unknown): void {
    this.listener?.(new MessageEvent("message", { data }));
  }

  count(type: ApprovalMessage["type"]): number {
    return this.sent.filter((message) => message.type === type).length;
  }
}

export const ids = { accountId, jobId };

/** SW が出す pending（試行 attempt のフォーム）。 */
export const pending = (attempt: string): ApprovalMessage => ({
  type: "approval.pending",
  request,
  attempt,
});

export function setup(
  options: {
    now?: () => number;
    outcome?: ConfirmDeps["outcome"];
    acceptWithinSec?: number;
    outcomeEverySec?: number;
  } = {},
) {
  const channel = new FakeChannel();
  const states: ConfirmState[] = [];
  const outcome = options.outcome ?? (() => Promise.resolve("open" as const));
  const controller = new ConfirmController(
    { accountId, jobId, deadline: 2000 },
    {
      channel,
      now: options.now ?? (() => 1000),
      outcome,
      pollMs: 5,
      acceptWithinSec: options.acceptWithinSec ?? 5,
      outcomeEverySec: options.outcomeEverySec ?? 5,
    },
    (state) => {
      states.push(state);
    },
  );
  return { channel, states, controller };
}

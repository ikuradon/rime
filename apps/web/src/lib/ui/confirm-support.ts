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
  private listener: ((event: MessageEvent<unknown>) => void) | undefined;

  postMessage(message: ApprovalMessage): void {
    this.sent.push(message);
  }

  addEventListener(_type: "message", listener: (event: MessageEvent<unknown>) => void): void {
    this.listener = listener;
  }

  close(): void {
    this.listener = undefined;
  }

  emit(message: ApprovalMessage): void {
    this.listener?.(new MessageEvent("message", { data: message }));
  }
}

/** locks.request の代わり。held なら別の処理（SW）がロックを持っている。 */
function locks(held: boolean): ConfirmDeps["locks"] {
  return {
    request: async (_name, _options, callback) => {
      await callback(held ? null : {});
    },
  };
}

export function setup(options: {
  held: boolean;
  now?: number;
  takeOver?: ConfirmDeps["takeOver"];
}) {
  const channel = new FakeChannel();
  const states: ConfirmState[] = [];
  const controller = new ConfirmController(
    { accountId, jobId, deadline: 2000 },
    {
      channel,
      locks: locks(options.held),
      now: () => options.now ?? 1000,
      takeOver: options.takeOver ?? (() => Promise.resolve("ignored")),
      pollMs: 5,
    },
    (state) => {
      states.push(state);
    },
  );
  return { channel, states, controller };
}

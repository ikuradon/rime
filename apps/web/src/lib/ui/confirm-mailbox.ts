import type { DbSource } from "../storage/index.ts";
import { ApprovalMailbox, type ApprovalIds } from "../worker/approval-mailbox.ts";
import type { ApprovalMessage } from "./confirm-contract.ts";
import type { ConfirmDeps } from "./confirm-types.ts";

/** The page reads the mailbox directly, even when its SW has no in-memory ask. */
export function openApprovalMailbox(db: DbSource, ids: ApprovalIds): ConfirmDeps["channel"] {
  const mailbox = new ApprovalMailbox(db);
  let ticket: number | undefined;
  let listener: ((event: MessageEvent<unknown>) => void) | undefined;
  let reading = false;
  let shown = false;

  async function poll(get: boolean): Promise<void> {
    if (reading || listener === undefined) return;
    reading = true;
    try {
      if (ticket === undefined || (get && shown)) {
        ticket = await mailbox.get(ids);
        shown = false;
      }
      const reply = await mailbox.read(ids, ticket);
      if (reply === null) return;
      if (reply.type === "approval.pending") shown = true;
      listener?.(new MessageEvent("message", { data: reply }));
    } catch {
      // A transient storage failure retries on the next clock tick.
    } finally {
      reading = false;
    }
  }

  return {
    postMessage(message: ApprovalMessage) {
      if (message.type === "approval.get") void poll(true);
      if (message.type === "approval.decide") void mailbox.decide(message).catch(() => {});
    },
    poll: () => {
      void poll(false);
    },
    addEventListener(_type, receive) {
      listener = receive;
    },
    close() {
      listener = undefined;
    },
  };
}

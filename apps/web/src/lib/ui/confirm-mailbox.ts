import type { DbSource } from "../storage/index.ts";
import { ApprovalMailbox, type ApprovalIds } from "../worker/approval-mailbox.ts";
import type { ApprovalMessage } from "./confirm-contract.ts";
import type { ConfirmDeps, SavedApproval } from "./confirm-types.ts";

/** The page reads the mailbox directly, even when its SW has no in-memory ask. */
export function openApprovalMailbox(db: DbSource, ids: ApprovalIds): ConfirmDeps["channel"] {
  const mailbox = new ApprovalMailbox(db);
  let ticket: number | undefined;
  let listener: ((event: MessageEvent<unknown>) => void) | undefined;
  let restore: ((saved: SavedApproval) => void) | undefined;
  let reading = false;
  let shown = false;

  async function poll(get: boolean): Promise<void> {
    if (reading || listener === undefined) return;
    reading = true;
    try {
      if (get && (ticket === undefined || shown)) {
        ticket = await mailbox.get(ids);
        shown = false;
      }
      const reply = await mailbox.readForPage(ids, ticket);
      if (reply === null) return;
      if ("phase" in reply) {
        restore?.(reply);
        return;
      }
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
    addEventListener(_type, receive, restoreSaved) {
      listener = receive;
      restore = restoreSaved;
    },
    close() {
      listener = undefined;
      restore = undefined;
    },
  };
}

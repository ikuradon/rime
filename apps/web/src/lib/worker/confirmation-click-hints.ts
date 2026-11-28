import { CONFIRM_WAKE, type ConfirmationClickMessage } from "../ui/confirm-contract.ts";

const WAKE_RESPONSE_MS = 250;

/** Broadcast only a wake ID. The registered worker supplies the target to the chosen window. */
export class ConfirmationClickHints {
  private readonly pending = new Map<
    string,
    { clientId: string; message: ConfirmationClickMessage; delivered(): void }
  >();

  constructor(private readonly channel: Pick<BroadcastChannel, "postMessage">) {}

  async wake(clientId: string, message: ConfirmationClickMessage): Promise<boolean> {
    const { attempt } = message;
    const reply = Promise.withResolvers<boolean>();
    this.pending.set(attempt, {
      clientId,
      message,
      delivered: () => {
        reply.resolve(true);
      },
    });
    const timer = setTimeout(() => {
      reply.resolve(false);
    }, WAKE_RESPONSE_MS);
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is same-origin.
      this.channel.postMessage({ type: CONFIRM_WAKE, attempt });
      return await reply.promise;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      this.pending.delete(attempt);
    }
  }

  reply(clientId: string, attempt: string, port: MessagePort): void {
    try {
      const pending = this.pending.get(attempt);
      if (pending?.clientId !== clientId) return;
      port.postMessage(pending.message);
      this.pending.delete(attempt);
      pending.delivered();
    } catch {
      // A closed page cannot receive the reply. The bounded wait handles the fallback.
    } finally {
      port.close();
    }
  }
}

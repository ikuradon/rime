// oxlint-disable eslint/max-lines-per-function -- both delivery paths share the same hint and cancellation
import type { WorkerDiagnostics } from "./diagnostics.ts";

const DIRECT_DELIVERY_MS = 250;

interface ApprovalClients {
  matchAll(options: {
    type: "window";
    includeUncontrolled: true;
  }): Promise<readonly { url: string; postMessage(message: unknown): void }[]>;
}

/** Send the hint while the job owns its lock, with a bounded wait for browser clients. */
export function approvalDelivery(
  clients: ApprovalClients,
  origin: string,
  channel: Pick<BroadcastChannel, "postMessage"> | undefined,
  diagnostics: Pick<WorkerDiagnostics<"worker">, "local">,
): (account: string, job: string, signal: AbortSignal) => Promise<void> {
  return async (account, job, signal) => {
    const hint = { type: "approval.changed", account, job };
    signal.throwIfAborted();
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is same-origin
      channel?.postMessage(hint);
      diagnostics.local("approval-broadcast-ok", { job });
    } catch {
      diagnostics.local("approval-broadcast-failed", { job });
    }

    const deadline = performance.now() + DIRECT_DELIVERY_MS;
    const cutoff = Promise.withResolvers<null>();
    const stop = (): void => {
      cutoff.resolve(null);
    };
    signal.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(stop, DIRECT_DELIVERY_MS);
    try {
      signal.throwIfAborted();
      // Delivery happens only after the race. A late matchAll result cannot send messages.
      const windows = await Promise.race([
        clients.matchAll({ type: "window", includeUncontrolled: true }),
        cutoff.promise,
      ]);
      signal.throwIfAborted();
      if (windows === null || performance.now() >= deadline) {
        diagnostics.local("approval-message-failed", { job });
        return;
      }
      const local = windows.filter((client) => new URL(client.url).origin === origin);
      diagnostics.local("approval-message-clients", { job, count: local.length });
      for (const client of local) {
        signal.throwIfAborted();
        if (performance.now() >= deadline) {
          diagnostics.local("approval-message-failed", { job });
          return;
        }
        try {
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- same-origin WindowClient
          client.postMessage(hint);
          diagnostics.local("approval-message-ok", { job });
        } catch {
          diagnostics.local("approval-message-failed", { job });
        }
      }
    } catch {
      signal.throwIfAborted();
      diagnostics.local("approval-message-failed", { job });
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  };
}

type Deliver = ReturnType<typeof approvalDelivery>;

/**
 * Test builds only (R1d-2 body, `RIME_PUSH_DELIVERY_DROP`): the approval hints sent by a push's own job handling go to
 * `dropped` instead of `deliver`. The push marks the signal of its job handling with `scope`; every other delivery
 * (a page-started resume, tick or decide, even for the same job at the same time) keeps `deliver`.
 */
export function dropInsidePush(
  deliver: Deliver,
  dropped: Deliver,
): { changed: Deliver; scope: (signal: AbortSignal) => AbortSignal } {
  const pushes = new WeakSet<AbortSignal>();
  return {
    changed: (account, job, signal) =>
      (pushes.has(signal) ? dropped : deliver)(account, job, signal),
    scope: (signal) => {
      const scoped = AbortSignal.any([signal]);
      pushes.add(scoped);
      return scoped;
    },
  };
}

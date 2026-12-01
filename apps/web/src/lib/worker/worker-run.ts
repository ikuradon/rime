/**
 * The Service Worker run ID (docs/r1d2-plan.md 4, R1d-2). Each SW global draws one random ID when it starts.
 * Push, click and delivery diagnostics carry it, and a page asks its controller for it over a MessageChannel,
 * so a device log shows whether the push and the page's controller were the same SW global.
 *
 * The query and reply carry only the type, a random nonce and the random run ID: never a script URL or origin.
 */
import { diagnosticUuid } from "../storage/index.ts";

export const WORKER_RUN_QUERY = "rime.worker-run";

/** The nonce of a page's run ID query, or undefined when `data` is something else. */
export function workerRunQuery(data: unknown): string | undefined {
  return data !== null &&
    typeof data === "object" &&
    "type" in data &&
    data.type === WORKER_RUN_QUERY &&
    "nonce" in data &&
    typeof data.nonce === "string" &&
    diagnosticUuid.test(data.nonce) &&
    !("run" in data)
    ? data.nonce
    : undefined;
}

export function workerRunReply(
  nonce: string,
  run: string,
): { type: string; nonce: string; run: string } {
  return { type: WORKER_RUN_QUERY, nonce, run };
}

/** The run ID in the reply to `nonce`, or undefined when the reply is anything else. */
export function workerRunFromReply(data: unknown, nonce: string): string | undefined {
  return data !== null &&
    typeof data === "object" &&
    "type" in data &&
    data.type === WORKER_RUN_QUERY &&
    "nonce" in data &&
    data.nonce === nonce &&
    "run" in data &&
    typeof data.run === "string" &&
    diagnosticUuid.test(data.run)
    ? data.run
    : undefined;
}

/**
 * The Service Worker run ID (docs/r1d2-plan.md 4, R1d-2). Each SW global draws one random ID when it starts.
 * Push, click and delivery diagnostics carry it, and a page asks its controller for it, so a device log shows
 * whether the push and the page's controller were the same SW global.
 *
 * The question never travels alone: it is a random nonce in the `run_query` field of an `approval.tick` the page
 * sends anyway, with a MessagePort for the answer. A diagnostic therefore never starts the worker by itself.
 * The answer carries only the type, the nonce and the random run ID: never a script URL or origin.
 */
import { diagnosticUuid } from "../storage/index.ts";

export const WORKER_RUN_REPLY = "rime.worker-run";
export const WORKER_RUN_FIELD = "run_query";

/** The nonce of a run ID question carried by a tick, or undefined when there is none. */
export function workerRunQuery(data: unknown): string | undefined {
  return data !== null &&
    typeof data === "object" &&
    "type" in data &&
    data.type === "approval.tick" &&
    WORKER_RUN_FIELD in data &&
    typeof data[WORKER_RUN_FIELD] === "string" &&
    diagnosticUuid.test(data[WORKER_RUN_FIELD])
    ? data[WORKER_RUN_FIELD]
    : undefined;
}

export function workerRunReply(
  nonce: string,
  run: string,
): { type: string; nonce: string; run: string } {
  return { type: WORKER_RUN_REPLY, nonce, run };
}

/** The run ID in the reply to `nonce`, or undefined when the reply is anything else. */
export function workerRunFromReply(data: unknown, nonce: string): string | undefined {
  return data !== null &&
    typeof data === "object" &&
    "type" in data &&
    data.type === WORKER_RUN_REPLY &&
    "nonce" in data &&
    data.nonce === nonce &&
    "run" in data &&
    typeof data.run === "string" &&
    diagnosticUuid.test(data.run)
    ? data.run
    : undefined;
}

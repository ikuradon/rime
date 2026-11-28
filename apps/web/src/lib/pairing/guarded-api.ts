import type { ApiClient } from "../api/index.ts";
import type { Trial } from "./trial.ts";

/** What the last, synchronous check sees of a request as it leaves: its path and method. */
export type Timely = (path: string, method: string | undefined) => void;

function requestUrl(input: string | URL | Request): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

/**
 * An API client bound to one open generation: its requests carry the generation's abort signal,
 * and every send, including a re-signed retry after a clock correction, first checks that the
 * generation is still the open one. `timely` is the last check, made as the request leaves, with
 * nothing asynchronous between it and the send: it throws once a deadline has passed. So the
 * order is always the generation first, the deadline last. Use it only after `Trial.begin`.
 */
export function guardedApi(api: ApiClient, trial: Trial, timely?: Timely): ApiClient {
  return api.withSignal(trial.signal).withTransport((inner) => async (input, init) => {
    await trial.guard();
    // Synchronous and last: nothing sits between this check and the send.
    if (timely !== undefined) timely(new URL(requestUrl(input)).pathname, init?.method);
    return inner(input, init);
  });
}

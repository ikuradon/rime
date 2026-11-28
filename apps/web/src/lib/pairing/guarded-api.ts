import type { ApiClient } from "../api/index.ts";
import type { Trial } from "./trial.ts";

/**
 * An API client bound to one open generation: its requests carry the generation's abort signal,
 * and every send, including a re-signed retry after a clock correction, first checks that the
 * generation is still the open one. `timely` is the last check, made as the request leaves: it
 * throws once a deadline has passed. Use it only after `Trial.begin`.
 */
export function guardedApi(api: ApiClient, trial: Trial, timely?: () => void): ApiClient {
  return api.withSignal(trial.signal).withTransport((inner) => async (input, init) => {
    await trial.guard();
    // Synchronous and last: nothing sits between this check and the send.
    timely?.();
    return inner(input, init);
  });
}

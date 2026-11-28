import type { ApiClient } from "../api/index.ts";
import type { Trial } from "./trial.ts";

/**
 * An API client bound to one open generation: its requests carry the generation's abort signal,
 * and every send, including a re-signed retry after a clock correction, first checks that the
 * generation is still the open one. Use it only after `Trial.begin`.
 */
export function guardedApi(api: ApiClient, trial: Trial): ApiClient {
  return api.withSignal(trial.signal).withTransport((inner) => async (input, init) => {
    await trial.guard();
    return inner(input, init);
  });
}

import { checkpointState } from "./checkpoint.ts";
import type { State, RequestState } from "./state.ts";
import { invariant } from "./wire.ts";

// rime-core sync::body_len allows 4 MiB including both inner envelope lists.
export const checkpointBudget = 4 * 1024 * 1024;
export const checkpointFixedBytes = 66;
export const checkpointMemberBytes = 32;
export const provisionalFixedBytes = 42;

export function fitCheckpoint(
  state: State,
  requests: RequestState[],
  version: 2 | 3 | 4,
  budget: number,
): Uint8Array {
  const bytes = checkpointState(state, requests, version);
  if (bytes.length <= budget) return bytes;
  bytes.fill(0);
  const shared = state.shared;
  invariant(shared !== undefined);
  const permits = new Set([...shared.once.values()].map(({ record }) => record.jobId));
  const optional = [...shared.history]
    .filter(([id]) => !permits.has(id))
    .toSorted(
      ([, left], [, right]) =>
        left.occurredAt - right.occurredAt || left.originSeq - right.originSeq,
    );
  // Find the smallest prefix of optional history to drop. Retained permit
  // evidence and the rest of the checkpoint count toward every trial.
  const original = new Map(shared.history);
  let lo = 0;
  let hi = optional.length + 1;
  while (lo < hi) {
    const middle = Math.floor((lo + hi) / 2);
    subtractHistory(shared.history, original, optional, middle);
    const trial = checkpointState(state, requests, version);
    const fits = trial.length <= budget;
    trial.fill(0);
    if (fits) hi = middle;
    else lo = middle + 1;
  }
  invariant(lo <= optional.length);
  subtractHistory(shared.history, original, optional, lo);
  return checkpointState(state, requests, version);
}

function subtractHistory<K, V>(
  target: Map<K, V>,
  original: Map<K, V>,
  optional: [K, V][],
  count: number,
): void {
  target.clear();
  for (const [key, row] of original) target.set(key, row);
  for (const [key] of optional.slice(0, count)) target.delete(key);
}

import { ApiFailure, type ApiClient } from "../api/index.ts";
import {
  canCancelRegistration,
  cancellationEnrollmentIds,
  completeRegistrationCancellation,
  inspectRegistrationCancellation,
  type Writer,
} from "../storage/index.ts";
import { cancelEnrollment } from "./initial.ts";
import { pendingEnrollments } from "./pairing-state.ts";

export type RegistrationCancellationResult = "cancelled" | "checking";

function terminal(error: unknown): boolean {
  return error instanceof ApiFailure && ["not_found", "enrollment_closed"].includes(error.code);
}

async function pendingIds(api: ApiClient, unbound: boolean): Promise<string[]> {
  try {
    return (await pendingEnrollments(api)).enrollments.map(({ enrollment_id }) => enrollment_id);
  } catch (error) {
    // The legacy recipient can expose a QR before the server knows its key.
    if (
      unbound &&
      error instanceof ApiFailure &&
      error.code === "unauthorized" &&
      error.status === 401
    )
      return [];
    throw error;
  }
}

/** Settle the associated registrations under the same lock before releasing the local reservation. */
export async function cancelRegistration(
  writer: Writer,
  api: ApiClient,
): Promise<RegistrationCancellationResult> {
  const before = await inspectRegistrationCancellation(writer);
  if (!before || before.origin !== api.origin || before.key !== api.signer?.publicKey)
    return "checking";
  const scoped = api.withSignal(AbortSignal.timeout(20_000));
  const ids = cancellationEnrollmentIds(before);
  const unbound = before.account === undefined;
  try {
    if (before.kind === "join") {
      await scoped.server();
      ids.push(...(await pendingIds(scoped, unbound)));
    }
    // A missing response to create or start cannot be resolved by an empty
    // listing. The original operation must be settled through its own flow.
    if (!canCancelRegistration(before, ids)) return "checking";
    for (const id of new Set(ids)) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Each cancellation must settle before the reservation is released.
      await cancelEnrollment(scoped, id).catch((error: unknown) => {
        if (!terminal(error)) throw error;
      });
    }
    if (before.kind === "join" && (await pendingIds(scoped, unbound)).length > 0) return "checking";
    return (await completeRegistrationCancellation(writer, before, ids)) ? "cancelled" : "checking";
  } catch (error) {
    if (error instanceof ApiFailure || (error instanceof Error && error.name === "TimeoutError"))
      return "checking";
    throw error;
  }
}

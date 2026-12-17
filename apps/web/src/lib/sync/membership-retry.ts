import type { DeviceList } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import type { PermissionLogOptions } from "./log.ts";
import { publishMembership } from "./membership.ts";

const MEMBERSHIP_ATTEMPTS = 3;

/**
 * Another tab or device can publish the same rotation first. Run the step again, up to
 * {@link MEMBERSHIP_ATTEMPTS} times in all, and only for a `conflict`. The step must be safe to run again:
 * each run reads the latest checkpoint first, so the winner's rotation is found current.
 */
export async function retryMembershipConflict<T>(step: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop
      return await step();
    } catch (cause) {
      if (
        attempt >= MEMBERSHIP_ATTEMPTS ||
        !(cause instanceof ApiFailure) ||
        cause.code !== "conflict"
      )
        throw cause;
    }
  }
}

/** {@link publishMembership}, run again when another publisher wins the rotation. */
export function publishMembershipRetrying(
  options: PermissionLogOptions & { roster?: DeviceList },
): ReturnType<typeof publishMembership> {
  return retryMembershipConflict(() => publishMembership(options));
}

import { ApiFailure } from "../api/index.ts";
import { bunkerClock } from "../sync/bunker.ts";
import type { PermissionLog } from "../sync/index.ts";
import type { PermissionsV2 } from "../sync/types.ts";
import { BunkerClockMismatch } from "./bunker-clock.ts";
import type { SignerOptions } from "./index.ts";
import { current } from "./ledger.ts";

/** Seconds a new URI must have left on the clock that ends it first. */
const minimumLife = 60;

/**
 * A new URI makes every earlier one invalid. API 2 records `scope`, which the user chose before this call and which
 * is all a client can get; the legacy API 1 has none and asks when the client connects.
 */
export async function createBunkerUri(
  { api, log, signerKey }: SignerOptions,
  scope?: PermissionsV2,
): Promise<string> {
  const { relay_url: relay } = await api.server();
  const uri = new URL(`bunker://${signerKey}`);
  uri.searchParams.append("relay", relay);
  /* oxlint-disable eslint/no-await-in-loop */
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const reply = await log.issueBunkerSecret(await current(log), scope);
    if (reply.result === "appended") {
      const { bunker } = await current(log);
      // Each clock counts towards the end of the URI, so on a device whose clock is far off it is already over.
      if (bunker?.secret === reply.secret && bunkerClock(api) + minimumLife > bunker.expiresAt)
        throw new BunkerClockMismatch();
      uri.searchParams.set("secret", reply.secret);
      return uri.href;
    }
    if (reply.result !== "behind") break;
  }
  /* oxlint-enable eslint/no-await-in-loop */
  throw new ApiFailure("unavailable");
}

/** The URI of `secret` stops working on every device, unless a client used it first. */
export async function cancelBunkerUri(log: PermissionLog, secret: string): Promise<void> {
  /* oxlint-disable eslint/no-await-in-loop */
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const snapshot = await current(log);
    if (snapshot.bunker?.secret !== secret) return;
    const reply = await log.cancelBunkerSecret?.(snapshot, secret);
    if (reply?.result === "appended") return;
    if (reply?.result !== "behind" && reply?.result !== "tag_taken") break;
  }
  /* oxlint-enable eslint/no-await-in-loop */
  throw new ApiFailure("unavailable");
}

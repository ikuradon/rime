import { type ApiClient, ApiFailure } from "../api/index.ts";
import { isRecord } from "../api/error.ts";
import { bunkerClock } from "../sync/bunker.ts";
import { hex } from "../sync/shared-wire.ts";
import type { PermissionLog } from "../sync/index.ts";
import type { PermissionsV2 } from "../sync/types.ts";
import { BunkerClockMismatch } from "./bunker-clock.ts";
import type { SignerOptions } from "./index.ts";
import { current } from "./ledger.ts";

/** Seconds a new URI must have left on the clock that ends it first. */
const minimumLife = 60;

/**
 * The ticket for the relay address of a new URI (docs/relay.md). A later server lets a new app in by it. It proves
 * nothing else, and is not derived from the secret. `undefined` from a server that does not know tickets yet.
 */
async function connectTicket(api: ApiClient): Promise<string | undefined> {
  let reply: unknown;
  try {
    reply = await api.request("POST", "/v1/connect-tickets");
  } catch (error) {
    if (error instanceof ApiFailure && error.code === "not_found") return undefined;
    throw error;
  }
  if (!isRecord(reply) || !hex(reply["ticket"])) throw new ApiFailure("invalid_response");
  return reply["ticket"];
}

/** The time of the server, in UNIX seconds, from which its relay does not take `ticket` any more. */
const ticketEnd = (ticket: string): number => Number.parseInt(ticket.slice(0, 16), 16);

/**
 * A new URI makes every earlier one invalid. API 2 records `scope`, which the user chose before this call and which
 * is all a client can get; the legacy API 1 has none and asks when the client connects.
 */
export async function createBunkerUri(
  { api, log, signerKey }: SignerOptions,
  scope?: PermissionsV2,
): Promise<string> {
  const relay = new URL((await api.server()).relay_url);
  /* oxlint-disable eslint/no-await-in-loop */
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const before = await current(log);
    // After the log, which can keep us waiting for long, and before the secret: without an answer there is no new URI,
    // and the earlier one stays valid.
    let ticket = await connectTicket(api);
    const reply = await log.issueBunkerSecret(before, scope);
    if (reply.result === "appended") {
      const { bunker } = await current(log);
      if (
        ticket !== undefined &&
        bunker?.secret === reply.secret &&
        ticketEnd(ticket) < bunker.expiresAt
      ) {
        // The device slept in between. A ticket from now on outlives the secret. Nobody has seen the secret yet.
        try {
          ticket = await connectTicket(api);
        } catch (error) {
          await cancelBunkerUri(log, reply.secret).catch(() => {});
          throw error;
        }
      }
      // Each clock counts towards the end of the URI, so on a device whose clock is far off it is already over.
      if (bunker?.secret === reply.secret && bunkerClock(api) + minimumLife > bunker.expiresAt)
        throw new BunkerClockMismatch();
      if (ticket !== undefined) relay.searchParams.set("t", ticket);
      const uri = new URL(`bunker://${signerKey}`);
      uri.searchParams.append("relay", relay.href);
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

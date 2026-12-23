import type { ClientSessionList, JobClaim } from "@rime/api-types";
import type { Nip46Request } from "../policy/index.ts";
import type { PermissionSnapshot } from "../sync/types.ts";
import type { Jobs } from "./jobs.ts";
import type { DecisionRecord } from "./ledger.ts";
import { NoReply } from "./request.ts";

export function confirmsSession(request: Nip46Request | undefined, record: DecisionRecord) {
  return (
    request?.method === "connect" && record.decision.kind === "allow" && record.effect === undefined
  );
}

/**
 * A `connect` with the secret of the current bunker URI is a new connection, also for an app that is already connected:
 * the user chose a scope for this URI. This holds for a secret that has expired or whose device was removed, so that such
 * a `connect` is refused and never answered for the old session. Any other `connect` of a connected app confirms its
 * session.
 */
export function startsConnection(
  request: Nip46Request,
  { bunker }: Pick<PermissionSnapshot, "bunker">,
): boolean {
  return (
    request.method === "connect" && request.secret !== null && request.secret === bunker?.secret
  );
}

export async function activeSession(
  jobs: Jobs,
  job: Pick<JobClaim, "client_generation">,
  snapshot: Pick<PermissionSnapshot, "clients">,
  signerKey: string,
  client: string,
): Promise<boolean> {
  const grants = snapshot.clients.get(client);
  if (grants?.connected !== true || grants.blocked) return false;
  const { sessions } = await jobs.api.request<ClientSessionList>("GET", "/v1/sessions");
  const row = sessions.find(
    (entry) => entry.signer_key === signerKey && entry.client_key === client,
  );
  if ((row?.generation ?? 0) !== job.client_generation) throw new NoReply();
  return row?.state === "known";
}

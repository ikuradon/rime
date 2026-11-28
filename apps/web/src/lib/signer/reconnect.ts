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

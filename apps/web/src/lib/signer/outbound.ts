import type { OutboundJob } from "@rime/api-types";
import { ApiFailure, opId } from "../api/index.ts";
import type { Permissions } from "../policy/index.ts";
import type { PermissionLog } from "../sync/index.ts";
import { clientMetadataFields, toMeta } from "../ui/client-meta.ts";
import { complete, withConversation, type ConversationContext } from "./conversation.ts";
import type { PushResult } from "./index.ts";
import { consistentEnvelope, hex32, type Jobs } from "./jobs.ts";
import { current, permissionsFor, finalize, type DecisionRecord } from "./ledger.ts";
import { digest, NoReply } from "./request.ts";

/** The server could not use any Relay of the URI, so no response can reach the client. */
export class RelaysUnavailable extends NoReply {}

export async function connectOutbound(
  context: ConversationContext,
  accountId: string,
  log: PermissionLog,
  uri: string,
  permissions: Permissions,
): Promise<PushResult> {
  const { client, secret, relays } = parseUri(uri);
  const { jobs } = context;
  await current(log);
  const job = await jobs.outbound({
    op_id: opId(),
    account_id: accountId,
    client_key: client,
  });
  try {
    if (!consistentEnvelope(job)) throw new NoReply();
    const { ready } = await jobs.step(
      job.job_id,
      { step: "prepare_relays", lease: job.lease, relays },
      "prepare_relays",
    );
    if (ready.length === 0) throw new NoReply();
    const record = await outboundDecision(job.job_id, client, uri, permissions);
    await recordApproval(log, jobs, job, record);
    await current(log);
    const response = await withConversation(context, job, client, (share, key) =>
      complete(
        context,
        job,
        client,
        job.job_id,
        {
          result: secret,
          session: { begin: { client_generation: job.client_generation }, relays: ready },
        },
        share,
        key,
      ),
    );
    await finalize(log, jobs, job.job_id);
    return response;
  } catch (error) {
    await jobs.release(job.job_id, job.lease);
    await finalize(log, jobs, job.job_id);
    if (error instanceof NoReply || error instanceof ApiFailure) return { kind: "released" };
    throw error;
  }
}

async function outboundDecision(
  jobId: string,
  client: string,
  uri: string,
  permissions: Permissions,
): Promise<DecisionRecord> {
  return {
    kind: "decision",
    client,
    requestId: jobId,
    jobId,
    requestHash: await digest(uri),
    decision: { kind: "allow" },
    effect: { kind: "connect", permissions },
  };
}

/** 画面の確認表示も同じ検査を使う。 */
export function parseUri(uri: string) {
  const target = new URL(uri);
  const relays = target.searchParams.getAll("relay");
  const [secret, ...extra] = target.searchParams.getAll("secret");
  const client = target.hostname;
  if (
    target.protocol !== "nostrconnect:" ||
    !hex32(client) ||
    secret === undefined ||
    secret === "" ||
    extra.length > 0 ||
    target.port !== "" ||
    target.username !== "" ||
    target.password !== "" ||
    target.hash !== "" ||
    (target.pathname !== "" && target.pathname !== "/") ||
    relays.length === 0
  ) {
    throw new ApiFailure("invalid_request");
  }

  const metadata = target.searchParams.getAll("metadata");
  const fields = clientMetadataFields(metadata.length === 1 ? metadata[0] : null);
  const claim = (key: string): string | null => {
    const values = target.searchParams.getAll(key);
    const value = values.length === 0 ? fields[key] : values.length === 1 ? values[0] : null;
    return typeof value === "string" && value.isWellFormed() ? value : null;
  };
  return {
    client,
    secret,
    relays,
    meta: toMeta(claim("name"), claim("url")),
    requestedPermissions: claim("perms"),
  };
}

async function recordApproval(
  log: PermissionLog,
  jobs: Jobs,
  job: OutboundJob,
  record: DecisionRecord,
) {
  const { client } = record;
  /* oxlint-disable eslint/no-await-in-loop */
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const snapshot = await permissionsFor(log, jobs, job.sync_head, record);
    if (snapshot.clients.get(client)?.blocked === true) throw new NoReply();
    const reply = await log.appendDecision(snapshot, record);
    if (reply.result === "behind") continue;
    if (reply.result === "appended") return;
    break;
  }
  /* oxlint-enable eslint/no-await-in-loop */
  throw new NoReply();
}

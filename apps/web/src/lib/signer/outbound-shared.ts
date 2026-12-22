// oxlint-disable import/max-dependencies -- the shared outbound writer binds the log, session and leased response
import type { ClientSessionList, OutboundJob } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import type { OutboundReservation, OutboundSessionStatus } from "../storage/index.ts";
import type { PermissionLog, PermissionSnapshot } from "../sync/index.ts";
import type { HistoryCandidate } from "../sync/shared-types.ts";
import { shortKey } from "../ui/client-meta.ts";
import {
  completeResponse,
  encryptedResponse,
  withConversation,
  type ConversationContext,
} from "./conversation.ts";
import { counter, hex32 } from "./jobs.ts";
import { current, type DecisionRecord } from "./ledger.ts";
import { parseUri, RelaysUnavailable } from "./outbound.ts";
import { digest, NoReply } from "./request.ts";
import { sharedEffect } from "./shared-ledger.ts";
import { canonicalPermissionClaims, expandTemplate, type PermissionTemplate } from "./templates.ts";

export async function outboundSession(
  { jobs, signerKey }: ConversationContext,
  client: string,
): Promise<OutboundSessionStatus> {
  const response = await jobs.api
    .withSignal(AbortSignal.timeout(4000))
    .request<ClientSessionList>("GET", "/v1/sessions");
  if (!Array.isArray(response?.sessions)) throw new ApiFailure("invalid_response");
  const matches = response.sessions.filter((row) => {
    if (
      !hex32(row?.client_key) ||
      !hex32(row.signer_key) ||
      !counter(row.generation) ||
      row.generation === 0 ||
      !["known", "blocked", "logged_out"].includes(row.state)
    )
      throw new ApiFailure("invalid_response");
    return row.signer_key === signerKey && row.client_key === client;
  });
  const [session] = matches;
  if (matches.length > 1) throw new ApiFailure("invalid_response");
  return session === undefined
    ? { state: "absent", generation: 0 }
    : { state: session.state, generation: session.generation };
}

interface SharedInput {
  context: ConversationContext;
  log: PermissionLog;
  job: OutboundJob;
  uri: string;
  template: PermissionTemplate;
  observed?: OutboundSessionStatus;
  replacements: OutboundReservation[];
  beforeComplete: (eventId: string) => Promise<void>;
}

// oxlint-disable-next-line eslint/max-lines-per-function -- preserves the order of one authorized response
export async function writeSharedOutbound({
  context,
  log,
  job,
  uri,
  template,
  observed,
  replacements,
  beforeComplete,
}: SharedInput): Promise<void> {
  const target = parseUri(uri);
  const { client, requestedPermissions, relays, secret } = target;
  const snapshot = await current(log, job.sync_head);
  const connectionSeq = snapshot.connectionSeq?.(client);
  if (connectionSeq === undefined) throw new NoReply();
  const record: DecisionRecord = {
    kind: "decision",
    client,
    requestId: job.job_id,
    requestHash: await digest(uri),
    jobId: job.job_id,
    decision: { kind: "allow" },
    effect: { kind: "connect", permissionsV2: expandTemplate(template, requestedPermissions) },
    outbound: { executionFence: job.lease.fence, jobDeadline: job.deadline },
  };
  const replaced = new Map(replacements.map((entry) => [entry.jobId, entry]));
  const check = async (latest: PermissionSnapshot): Promise<void> => {
    const session = await outboundSession(context, client);
    if (
      latest.members?.includes(context.jobs.api.signer?.publicKey ?? "") !== true ||
      latest.connectionSeq?.(client) !== connectionSeq ||
      latest.clients.get(client)?.blocked === true ||
      [...latest.pending.values()].some(({ record: pending }) => {
        if (
          pending.kind !== "decision" ||
          pending.client !== client ||
          pending.jobId === job.job_id ||
          pending.effect?.kind !== "connect"
        )
          return false;
        const prior = replaced.get(pending.jobId);
        return (
          prior === undefined ||
          pending.outbound?.executionFence !== prior.fence ||
          pending.outbound.jobDeadline !== prior.deadline
        );
      }) ||
      session.generation !== job.client_generation ||
      session.state === "blocked" ||
      (observed !== undefined &&
        (observed.generation !== session.generation || observed.state !== session.state))
    )
      throw new NoReply();
  };
  await appendShared(log, record, check, job.sync_head);
  await authorizeOutbound(context, log, job, record, check);
  const { ready } = await context.jobs.step(
    job.job_id,
    { step: "prepare_relays", lease: job.lease, relays },
    "prepare_relays",
  );
  if (ready.length === 0) throw new RelaysUnavailable();
  const answer = {
    result: secret,
    session: { begin: { client_generation: job.client_generation }, relays: ready },
  };
  await withConversation(context, job, client, async (share, key) => {
    const response = encryptedResponse(context, job, client, job.job_id, answer, key);
    const eventId = context.wasm.eventId(response);
    const claims = canonicalPermissionClaims(requestedPermissions);
    await appendShared(
      log,
      {
        kind: "job_history",
        jobId: job.job_id,
        executionFence: job.lease.fence,
        jobDeadline: job.deadline,
        responseEventId: eventId,
        client,
        display: {
          appName: shortKey(client),
          method: "connect",
          ...(claims === undefined ? {} : { requestedPermissions: claims }),
        },
        mode: "manual",
        result: "ok",
      },
      check,
    );
    await authorizeOutbound(context, log, job, record, check, eventId);
    await beforeComplete(eventId);
    await completeResponse(context, job, client, answer, share, response);
  });
}

async function authorizeOutbound(
  { jobs }: ConversationContext,
  log: PermissionLog,
  job: OutboundJob,
  record: DecisionRecord,
  check: (snapshot: PermissionSnapshot) => Promise<void>,
  eventId?: string,
): Promise<void> {
  const snapshot = await current(log);
  await check(snapshot);
  const pending = snapshot.pending.get(job.job_id);
  const candidates = [...(snapshot.shared?.historyCandidates.values() ?? [])].filter(
    ({ record: candidate }) => candidate.jobId === job.job_id,
  );
  if (
    snapshot.memberVersion === undefined ||
    JSON.stringify(pending?.record) !== JSON.stringify(record) ||
    (eventId === undefined
      ? candidates.length > 0
      : candidates.length !== 1 || candidates[0]?.record.responseEventId !== eventId) ||
    sharedEffect(snapshot, record, { version: 2 }, jobs.api.now()).kind !== "allow"
  )
    throw new NoReply();
  await jobs.step(
    job.job_id,
    {
      step: "authorize",
      lease: job.lease,
      sync_head: snapshot.head,
      member_version: snapshot.memberVersion,
    },
    "authorized",
  );
}

async function appendShared(
  log: PermissionLog,
  record: DecisionRecord | HistoryCandidate,
  check: (snapshot: PermissionSnapshot) => Promise<void>,
  minimum = 0,
): Promise<void> {
  /* oxlint-disable eslint/no-await-in-loop */
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const snapshot = await current(log, minimum);
    await check(snapshot);
    const reply =
      record.kind === "decision"
        ? await log.appendDecision(snapshot, record)
        : await log.appendApproval?.(snapshot, record);
    if (reply?.result === "appended") return;
    if (
      reply?.result === "behind" ||
      (reply?.result === "unavailable" && reply.reason === "transport")
    )
      continue;
    if (reply?.result === "tag_taken") {
      const { collision } = reply;
      const records =
        collision.kind === "record"
          ? [collision.record]
          : [...collision.requests.map(({ original }) => original), ...(collision.records ?? [])];
      if (records.some((saved) => JSON.stringify(saved) === JSON.stringify(record))) return;
    }
    break;
  }
  /* oxlint-enable eslint/no-await-in-loop */
  throw new NoReply();
}

// oxlint-disable import/max-dependencies -- the outbound flow wires the legacy and shared job steps
import type { OutboundJob } from "@rime/api-types";
import { ApiFailure, opId } from "../api/index.ts";
import type { Permissions } from "../policy/index.ts";
import type { PermissionLog } from "../sync/index.ts";
import type { ApprovalDisplay } from "../sync/shared-types.ts";
import { clientMetadataFields, shortKey, toMeta } from "../ui/client-meta.ts";
import {
  complete,
  completeResponse,
  encryptedResponse,
  withConversation,
  type ConversationContext,
} from "./conversation.ts";
import type { PushResult } from "./index.ts";
import { consistentEnvelope, hex32, type Jobs } from "./jobs.ts";
import { current, permissionsFor, finalize, type DecisionRecord } from "./ledger.ts";
import { digest, NoReply } from "./request.ts";
import { appendApproval } from "./shared-job.ts";
import { authorizeSharedEffect } from "./shared-ledger.ts";
import {
  canonicalPermissionClaims,
  expandTemplate,
  isTemplate,
  type PermissionTemplate,
} from "./templates.ts";

/**
 * 端末から始める接続で付与するもの。版 1（従来）は画面で選んだ Permissions をそのまま、
 * 版 2（共有）は利用者が選んだテンプレートを、共有の受信の接続と同じ `expandTemplate` で展開する（5.1、5.5）。
 */
export type OutboundGrant = { permissions: Permissions } | { template: PermissionTemplate };

type ConnectEffect = NonNullable<DecisionRecord["effect"]>;

function effectFor(
  protocol: number,
  grant: OutboundGrant,
  requestedPermissions: string | null,
): ConnectEffect {
  if (protocol === 2) {
    if (!("template" in grant) || !isTemplate(grant.template))
      throw new ApiFailure("invalid_request");
    return { kind: "connect", permissionsV2: expandTemplate(grant.template, requestedPermissions) };
  }
  if (!("permissions" in grant)) throw new ApiFailure("invalid_request");
  return { kind: "connect", permissions: grant.permissions };
}

export async function connectOutbound(
  context: ConversationContext,
  accountId: string,
  log: PermissionLog,
  uri: string,
  grant: OutboundGrant,
): Promise<PushResult> {
  const { client, requestedPermissions } = parseUri(uri);
  const { jobs } = context;
  const shared = jobs.api.protocol === 2;
  // 付与は URI を検査したこの時点で決める（ジョブを作る前に、版と選択の組を確かめる）。
  const effect = effectFor(jobs.api.protocol, grant, requestedPermissions);
  const job = await jobs.outbound({
    op_id: opId(),
    account_id: accountId,
    client_key: client,
  });
  try {
    if (!consistentEnvelope(job)) throw new NoReply();
    return shared
      ? await connectShared(context, log, job, uri, effect, requestedPermissions)
      : await connectLegacy(context, log, job, uri, effect);
  } catch (error) {
    await jobs.release(job.job_id, job.lease);
    await finalize(log, jobs, job.job_id);
    if (error instanceof NoReply || error instanceof ApiFailure) return { kind: "released" };
    throw error;
  }
}

/** 版 1（従来）: Relay の準備 → 承認の記録 → 応答と完了。 */
async function connectLegacy(
  context: ConversationContext,
  log: PermissionLog,
  job: OutboundJob,
  uri: string,
  effect: ConnectEffect,
): Promise<PushResult> {
  const { jobs } = context;
  const { client, secret, relays } = parseUri(uri);
  const { ready } = await jobs.step(
    job.job_id,
    { step: "prepare_relays", lease: job.lease, relays },
    "prepare_relays",
  );
  if (ready.length === 0) throw new NoReply();
  const record = await outboundDecision(job.job_id, client, uri, effect);
  await recordApproval(log, jobs, job, record);
  const answer = {
    result: secret,
    session: { begin: { client_generation: job.client_generation }, relays: ready },
  };
  const response = await withConversation(context, job, client, (share, key) =>
    complete(context, job, client, job.job_id, answer, share, key),
  );
  await finalize(log, jobs, job.job_id);
  return response;
}

/**
 * 版 2（共有）: 共有のジョブと同じ順序で進める。承認（展開した許可）を記録し、最新の head でジョブを認可してから
 * Relay を準備する。応答を作ったら、その応答の履歴の候補を一度だけ書き、最新の head で認可し直してから完了を送る。
 * 接続の確定（settleConnect）は、この候補とサーバの完了（同じ fence・応答 ID・session_applied）の照合で行う。
 */
async function connectShared(
  context: ConversationContext,
  log: PermissionLog,
  job: OutboundJob,
  uri: string,
  effect: ConnectEffect,
  requestedPermissions: string | null,
): Promise<PushResult> {
  const { jobs } = context;
  const { client, secret, relays } = parseUri(uri);
  const record = await outboundDecision(job.job_id, client, uri, effect);
  await recordApproval(log, jobs, job, record);
  await authorizeOutbound(jobs, log, job, record);
  const { ready } = await jobs.step(
    job.job_id,
    { step: "prepare_relays", lease: job.lease, relays },
    "prepare_relays",
  );
  if (ready.length === 0) throw new NoReply();
  const answer = {
    result: secret,
    session: { begin: { client_generation: job.client_generation }, relays: ready },
  };
  const response = await withConversation(context, job, client, async (share, key) => {
    const event = encryptedResponse(context, job, client, job.job_id, answer, key);
    await recordHistory(log, job, client, context.wasm.eventId(event), requestedPermissions);
    await authorizeOutbound(jobs, log, job, record);
    return completeResponse(context, job, client, answer, share, event);
  });
  await finalize(log, jobs, job.job_id);
  return response;
}

/** 最新の head で、記録した承認がまだ有効か（狭める変更がないか）を確かめ、ジョブを認可する。 */
async function authorizeOutbound(
  jobs: Jobs,
  log: PermissionLog,
  job: OutboundJob,
  record: DecisionRecord,
): Promise<void> {
  const decision = await authorizeSharedEffect(jobs, record, job.lease, await current(log), {
    version: 2,
    clientGeneration: job.client_generation,
  });
  if (decision.kind !== "allow") throw new NoReply();
}

async function outboundDecision(
  jobId: string,
  client: string,
  uri: string,
  effect: ConnectEffect,
): Promise<DecisionRecord> {
  return {
    kind: "decision",
    client,
    requestId: jobId,
    jobId,
    requestHash: await digest(uri),
    decision: { kind: "allow" },
    effect,
  };
}

/** 履歴の表示。名前は申告値を使わず C の短縮鍵（共有の受信と同じ）。申告の操作は無害化した正規形だけ。 */
export function outboundDisplay(
  client: string,
  requestedPermissions: string | null,
): ApprovalDisplay {
  const claims = canonicalPermissionClaims(requestedPermissions);
  return {
    appName: shortKey(client),
    method: "connect",
    ...(claims === undefined ? {} : { requestedPermissions: claims }),
  };
}

/**
 * 版 2 の接続の履歴の候補。ジョブ・fence・応答の ID で一意のタグを持つので、同じ応答の候補は一度しか書けない
 * （すでにあれば tag_taken）。候補はサーバの完了（同じ fence と応答 ID）と照合できたときだけ履歴になり、
 * 完了しなかったジョブの候補は接続を確定させない。
 */
async function recordHistory(
  log: PermissionLog,
  job: OutboundJob,
  client: string,
  responseEventId: string,
  requestedPermissions: string | null,
): Promise<void> {
  const snapshot = await current(log);
  if (snapshot.memberVersion === undefined) throw new NoReply();
  const appended = await appendApproval(log, snapshot, {
    kind: "job_history",
    jobId: job.job_id,
    executionFence: job.lease.fence,
    responseEventId,
    jobDeadline: job.deadline,
    client,
    display: outboundDisplay(client, requestedPermissions),
    mode: "manual",
    result: "ok",
  });
  if (!appended) throw new NoReply();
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

// oxlint-disable import/max-dependencies -- public workflow wires the isolated protocol components
import type { JobClaim, JobOutcome, PushMessage } from "@rime/api-types";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import type { Nip46Request, Permissions } from "../policy/index.ts";
import type { CurrentDeviceRef, DbSource, JobWriter } from "../storage/index.ts";
import type { PermissionLog, RequestIdentity } from "../sync/index.ts";
import type { PermissionsV2 } from "../sync/types.ts";
import { ask } from "./approval.ts";
import { cancelBunkerUri, createBunkerUri } from "./bunker-uri.ts";
import { complete, withConversation, type ConversationContext } from "./conversation.ts";
import { Jobs, consistentClaim, counter, hex32, isApiError } from "./jobs.ts";
import {
  authorize,
  checkInherited,
  current,
  finalize,
  permissionsFor,
  type Authorization,
} from "./ledger.ts";
import type { ApprovalDisplay } from "../sync/shared-types.ts";
import { handleSharedJob } from "./shared-job.ts";
import { notify, type StageNotifier } from "./stage.ts";
import { connectOutbound } from "./outbound.ts";
import { SharedOutbound } from "./outbound-results.ts";
import { perform, type Answer } from "./methods.ts";
import { activeSession, confirmsSession } from "./reconnect.ts";
import {
  decodeRequest,
  NoReply,
  proposal,
  verifiedRequest,
  type Approval,
  type ApprovalRequest,
} from "./request.ts";
import type { DecodedRequest, SignerWasm } from "./wasm.ts";

export type { Approval, ApprovalRequest } from "./request.ts";
export type { SignerWasm } from "./wasm.ts";

export interface SignerOptions {
  api: ApiClient;
  accountId: string;
  /** Trusted keys for this account. */
  userKey: string;
  signerKey: string;
  db: DbSource;
  current?: CurrentDeviceRef;
  jobWriter?: JobWriter;
  wasm: SignerWasm;
  log: PermissionLog;
  /** Resolves when the user decides. The signal closes the prompt when its lease ends. */
  approve?: (notice: ApprovalRequest, signal: AbortSignal) => Promise<Approval>;
  /** Configured candidates for an incoming switch_relays request. */
  relayCandidates?: () => readonly string[] | Promise<readonly string[]>;
  /** Value-free stage notifications for observability; never changes the flow. */
  stage?: StageNotifier;
  /** Enrollment, membership and revocation notifications belong to their own handlers. */
  onAccountPush?: (message: Exclude<PushMessage, { type: "job" | "sync" }>) => void | Promise<void>;
}

export type PushResult =
  | {
      kind: "completed" | "republished";
      eventId: string;
      display?: ApprovalDisplay;
      automatic?: boolean;
      pressed?: boolean;
      /** The answer the app got: the result, a refusal by the rules or the user (`pressed`), or another error. */
      result?: "ok" | "denied" | "error";
      client?: string;
      /** What a new connection by bunker URI was granted. */
      paired?: PermissionsV2;
    }
  | { kind: "released" | "ignored" | "handled" | "deferred"; overtaken?: true };

/** The request that waits for the user, under the fence the server will record for the wait. */
export interface AskedRequest {
  fence: number;
  client: string;
  display: ApprovalDisplay;
}

/** Called once the wait is in the shared log, before the server's reply. Called with nothing if the server refuses it. */
export type OnAsking = (request?: AskedRequest) => void;

type JobResult = PushResult & { kind: "completed" | "republished" | "released" | "ignored" };

export class Signer {
  private readonly jobs: Jobs;
  private readonly methods: ConversationContext;
  private readonly active = new Set<string>();

  constructor(private readonly options: SignerOptions) {
    const { api, db, wasm, userKey, signerKey, accountId } = options;
    if (![userKey, signerKey, accountId].every((key) => hex32(key)))
      throw new ApiFailure("invalid_request");
    this.jobs = new Jobs(api);
    this.methods = { wasm, db, jobs: this.jobs, userKey, signerKey };
  }

  /** Accepts the decrypted, decoded Web Push payload. */
  async handlePush(message: PushMessage): Promise<PushResult> {
    if ("account_id" in message && message.account_id !== this.options.accountId)
      return { kind: "ignored" };
    if (message.type === "job") {
      if (!hex32(message.job_id) || !counter(message.deadline)) return { kind: "ignored" };
      if (this.options.api.protocol === 2)
        return this.handleShared(await this.jobs.outcome(message.job_id));
      return this.handleJob(message.job_id);
    }
    if (message.type === "sync") {
      await current(this.options.log, message.head);
    } else {
      await this.options.onAccountPush?.(message);
    }
    return { kind: "handled" };
  }

  handleShared(outcome: JobOutcome, asking?: OnAsking): Promise<PushResult> {
    if (this.options.api.protocol !== 2) throw new ApiFailure("unavailable");
    return handleSharedJob(this.options, this.methods, outcome, asking);
  }

  private async handleJob(id: string): Promise<JobResult> {
    if (this.active.has(id)) return { kind: "ignored" };
    this.active.add(id);
    let claim: JobClaim | undefined;
    try {
      claim = await this.jobs.claim(id);
      notify(this.options, "claimed", id);
      if (claim.job_id !== id || !consistentClaim(claim)) throw new NoReply();
      const { api } = this.options;
      if (api.now() >= claim.lease.expires_at) throw new NoReply();
      return await this.inbound(claim);
    } catch (error) {
      if (claim !== undefined) {
        if (hex32(claim.lease?.lease_id) && counter(claim.lease.fence)) {
          await this.jobs.release(id, claim.lease);
        }
        if (error instanceof NoReply || error instanceof ApiFailure) {
          notify(this.options, "released", id);
          return { kind: "released" };
        }
      }
      if (
        isApiError(error, "conflict") ||
        isApiError(error, "lease_lost") ||
        isApiError(error, "job_closed") ||
        isApiError(error, "not_found") ||
        isApiError(error, "forbidden")
      ) {
        notify(this.options, "released", id);
        return { kind: "ignored" };
      }
      notify(this.options, "failed", id);
      throw error;
    } finally {
      this.active.delete(id);
    }
  }

  private inbound(job: JobClaim): Promise<JobResult> {
    const { wasm, signerKey, log } = this.options;
    const event = verifiedRequest(wasm, signerKey, job);
    const client = event.pubkey;
    return withConversation(this.methods, job, client, async (share, key) => {
      const { parsed, identity } = await decodeRequest(this.methods, job, event, key);
      const request = "request" in parsed ? parsed.request : undefined;
      const auth = await checkInherited(
        log,
        await this.authorizeRequest(job, parsed, identity),
        request,
      );
      if (auth.kind === "republish") {
        const response = await this.jobs.step(
          job.job_id,
          { step: "republish", lease: job.lease, response_event_id: auth.eventId },
          "republished",
        );
        notify(this.options, "completed", job.job_id);
        return { kind: "republished", eventId: response.event_id };
      }
      const answer = await this.answer(job, auth, request);
      await current(log);
      const response = await complete(this.methods, job, client, parsed.id, answer, share, key);
      notify(this.options, "completed", job.job_id);
      if (
        auth.kind === "proceed" &&
        auth.record.effect?.kind === "connect" &&
        "session" in answer &&
        answer.session?.begin
      ) {
        await finalize(log, this.jobs, auth.record.jobId);
      }
      return response;
    });
  }

  private async answer(
    job: JobClaim,
    auth: Extract<Authorization, { kind: "deny" | "proceed" }>,
    request: Nip46Request | undefined,
  ): Promise<Answer> {
    if (auth.kind === "deny") return { error: auth.reason };
    if (auth.record.decision.kind === "deny") return { error: auth.record.decision.reason };
    if (request === undefined) return { error: "invalid_request" };
    if (confirmsSession(request, auth.record)) {
      const { log, signerKey } = this.options;
      const { client } = auth.record;
      const snapshot = await current(log);
      if (!(await activeSession(this.jobs, job, snapshot, signerKey, client)))
        return { error: "not_connected" };
      const latest = await current(log);
      if (
        latest.clients.get(client)?.connected !== true ||
        latest.currentRequest(client, auth.record.requestId)?.narrowed !== false
      )
        return { error: "permissions_changed" };
    }
    notify(this.options, "signing", job.job_id);
    await current(this.options.log);
    const answer = await perform(
      this.methods,
      job,
      request,
      auth.signatures,
      this.options.relayCandidates ?? (() => []),
    );
    if ("result" in answer && auth.inherited) {
      const latest = await checkInherited(this.options.log, auth, request);
      if (latest.kind === "deny") return { error: latest.reason };
    }
    notify(this.options, "signed", job.job_id);
    return answer;
  }

  private async authorizeRequest(job: JobClaim, parsed: DecodedRequest, identity: RequestIdentity) {
    const { log, signerKey } = this.options;
    let approval: Approval | undefined;
    let denySpentSecret = false;
    /* oxlint-disable eslint/no-await-in-loop */
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const snapshot = await permissionsFor(log, this.jobs, job.sync_head, identity);
      const prior = snapshot.currentRequest(identity.client, identity.requestId)?.original;
      const request = "request" in parsed ? parsed.request : undefined;
      const sessionKnown =
        prior === undefined &&
        request?.method === "connect" &&
        (await activeSession(this.jobs, job, snapshot, signerKey, identity.client));
      const proposed = proposal(
        identity,
        parsed,
        snapshot,
        approval,
        denySpentSecret,
        prior,
        sessionKnown,
      );
      if (proposed === "ask" && "request" in parsed && parsed.request.method === "connect") {
        notify(this.options, "approval_requested", job.job_id);
        approval = await ask(this.jobs, this.options, job, identity.client, parsed.request);
        notify(this.options, "resumed", job.job_id);
        continue;
      }
      if (proposed === "ask") throw new NoReply();
      const auth = await authorize(log, this.jobs, snapshot, proposed);
      if (auth.kind === "behind") continue;
      if (auth.kind === "secret_spent") {
        if (denySpentSecret) throw new NoReply();
        denySpentSecret = true;
        continue;
      }
      if (auth.kind === "wait") throw new NoReply();
      return auth;
    }
    /* oxlint-enable eslint/no-await-in-loop */
    throw new NoReply();
  }

  /** `bunker-uri.ts`. */
  createBunkerUri(scope?: PermissionsV2): Promise<string> {
    return createBunkerUri(this.options, scope);
  }

  /** `bunker-uri.ts`. */
  cancelBunkerUri(secret: string): Promise<void> {
    return cancelBunkerUri(this.options.log, secret);
  }

  /** Starts an already user-approved, device-initiated connection. */
  connectOutbound(uri: string, permissions: Permissions): Promise<PushResult> {
    const { accountId, log } = this.options;
    if (this.options.api.protocol !== 1) throw new ApiFailure("unavailable");
    return connectOutbound(this.methods, accountId, log, uri, permissions);
  }

  get sharedOutbound(): SharedOutbound {
    return new SharedOutbound(this.methods, this.options.log, this.options.current);
  }
}

// oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-classes-per-file -- the shared job mixes a lease, ledger and one in-memory conversation
import type {
  JobClaim,
  JobClaimRequest,
  JobOutcome,
  Lease,
  UnsignedNostrEvent,
} from "@rime/api-types";
import type { DeviceShare } from "../account/wasm.ts";
import { ApiFailure } from "../api/error.ts";
import { approvalKey, matchesSource, onceSeconds, sameIdentity } from "../sync/shared-state.ts";
import type { ApprovalDisplay, ApprovalRecord, ApprovalSource } from "../sync/shared-types.ts";
import { bunkerNow } from "../sync/bunker.ts";
import { displayHash, isDisplay, u64 } from "../sync/shared-wire.ts";
import type {
  AppendResult,
  PermissionLog,
  PermissionSnapshot,
  RequestIdentity,
} from "../sync/types.ts";
import type { Nip46Request } from "../policy/index.ts";
import {
  completeResponse,
  encryptedResponse,
  withConversation,
  type ConversationContext,
} from "./conversation.ts";
import type { OnAsking, PushResult, SignerOptions } from "./index.ts";
import { consistentClaim, hex32, isApiError } from "./jobs.ts";
import { current, finalize, permissionsFor, type DecisionRecord } from "./ledger.ts";
import { perform, type Answer, type Carry } from "./methods.ts";
import { activeSession, confirmsSession, startsConnection } from "./reconnect.ts";
import { notify } from "./stage.ts";
import { decodeSharedRequest, LogMoved, NoReply, verifiedRequest } from "./request.ts";
import {
  authorizeHead,
  bindSharedRequest,
  matchShortPermit,
  mayRepublish,
  sharedChoice,
  sharedEffect,
  type EffectDecision,
} from "./shared-ledger.ts";
import { signingParts, type SignerConversation } from "./wasm.ts";
import {
  burstWarning,
  requestExpiredNotice,
  sharedProposal,
  displayFor,
  validSelection,
  type SharedSelection,
} from "./shared-proposal.ts";
import {
  displayVariants,
  sharedClientMetadataWriter,
  withClaimedClient,
} from "./shared-display.ts";
import { reserveLocalSignature } from "./auto-sign.ts";
import { signRule } from "./sign-rules.ts";

/** How often one step is tried against a log that moves. Each failure means that another record was added. */
const LOG_ATTEMPTS = 8;
/**
 * How many times one run may call `claim`: the first one, the one that replaces a lease it found, the one that gives a
 * refusal its own lease, and one more try.
 */
const CLAIM_LIMIT = 4;

// The caller owns the job Web Lock throughout this operation.
// oxlint-disable-next-line eslint/max-lines-per-function -- claim, run and release with the stage notifications
export async function handleSharedJob(
  options: SignerOptions,
  context: ConversationContext,
  outcome: JobOutcome,
  asking?: OnAsking,
): Promise<PushResult> {
  const { jobs } = context;
  const id = outcome.job_id;
  const wait = outcome.approval;
  if (outcome.state !== "open" && outcome.state !== "awaiting_approval") return { kind: "ignored" };
  if (wait !== undefined) {
    const snapshot = await current(options.log);
    const pending = snapshot.shared?.pendingApprovals.get(
      approvalKey({ jobId: id, approvalFence: wait.fence }),
    );
    if (pending === undefined) return { kind: "ignored" };
    const choice = sharedChoice(
      snapshot,
      pending.record,
      outcome,
      pending.record.displayHash,
      { version: 2 },
      jobs.api.now(),
    );
    if (choice.kind === "waiting") return { kind: "ignored" };
  }
  const held: { lease?: Lease } = {};
  let claims = 0;
  let own = false;
  let overtaken: boolean | undefined;
  const take = async (request: JobClaimRequest) => {
    if (claims === CLAIM_LIMIT) throw overtaken === true ? new Overtaken() : new NoReply();
    claims += 1;
    const next = checkedClaim(await jobs.claim(id, request), id);
    // Each claim after the first exists to leave the lease before it behind.
    if (next.lease.lease_id === held.lease?.lease_id) throw new NoReply();
    held.lease = next.lease;
    own = request.restart !== undefined;
    return next;
  };
  const fresh = wait === undefined ? {} : { approval_fence: wait.fence };
  try {
    let claim = await take(fresh);
    notify(options, wait === undefined ? "claimed" : "resumed", id);
    // An existing lease could have consumed a nonce before the worker stopped.
    if (outcome.lease_expires_at !== undefined) claim = await take({ restart: claim.lease });
    if (jobs.api.now() >= claim.lease.expires_at) throw new NoReply();
    let refused: string | undefined;
    /* oxlint-disable eslint/no-await-in-loop -- each claim replaces the one before it */
    for (;;) {
      try {
        return await inbound(options, context, claim, outcome, { own, refused }, asking);
      } catch (error) {
        if (!(error instanceof ClaimSpent)) throw error;
        refused = error.refusal ?? refused;
        overtaken = error.overtaken && refused === undefined && overtaken !== false;
        claim = await take(error.ended ? fresh : { restart: claim.lease }).catch(
          (failure: unknown) => {
            // The server ended the lease before it could be replaced.
            if (error.ended || !isApiError(failure, "lease_lost")) throw failure;
            return take(fresh);
          },
        );
      }
    }
    /* oxlint-enable eslint/no-await-in-loop */
  } catch (error) {
    const { lease } = held;
    if (lease !== undefined && !isApiError(error, "job_closed")) await jobs.release(id, lease);
    if (
      error instanceof NoReply ||
      isApiError(error, "lease_lost") ||
      isApiError(error, "job_closed") ||
      isApiError(error, "not_found") ||
      isApiError(error, "forbidden")
    ) {
      notify(options, "released", id);
      return { kind: "released", ...(error instanceof Overtaken && { overtaken: true }) };
    }
    // 別の端末が lease を持っている（conflict）のは失敗ではない。例外はそのまま投げる。
    notify(options, isApiError(error, "conflict") ? "released" : "failed", id);
    throw error;
  }
}

function checkedClaim(claim: JobClaim, id: string) {
  if (claim.job_id !== id || !consistentClaim(claim)) throw new NoReply();
  return claim;
}

interface Inbound {
  options: SignerOptions;
  context: ConversationContext;
  job: JobClaim;
  outcome: JobOutcome;
  share: DeviceShare;
  key: SignerConversation;
  identity: RequestIdentity;
  parsed: ReturnType<typeof decodeSharedRequest>["parsed"];
  paramsHash: string;
  display: ApprovalDisplay;
  request?: Nip46Request;
  asking?: OnAsking;
  /**
   * Only for a lease that this run made with a restart: up to this position the log holds nothing newer than the lease
   * but this run's own `job_history`. A plain claim can return a lease that another worker of this device already uses.
   */
  madeAt?: number;
  /** The refusal that this run already decided on. The run stays with it, but the log is still judged each time. */
  refused?: string;
  /**
   * The log to judge the next step from, without reading it again: as this run's own append left it, or as the server
   * just authorized it. The server compares its head again at that step, and before it this device compares the head
   * with the newest log that it holds itself. Every judgement and append takes it away (`handedOn`), so after a refusal by
   * the server, or any other failure, the log is always read.
   */
  known?: PermissionSnapshot | undefined;
  /** The position of the log that the last judgement read. */
  readTo?: number;
  /** What the server last authorized this lease for: the position of the log, and the refusal if it is one. */
  authorized?: { seq: number; refusal: string | undefined };
}

function inbound(
  options: SignerOptions,
  context: ConversationContext,
  job: JobClaim,
  outcome: JobOutcome,
  { own, refused }: { own: boolean; refused: string | undefined },
  asking?: OnAsking,
) {
  const event = verifiedRequest(options.wasm, options.signerKey, job);
  return withConversation(context, job, event.pubkey, async (share, key) => {
    const decoded = decodeSharedRequest(options, job, key);
    const { identity, parsed, paramsHash } = decoded;
    const request = "request" in parsed ? parsed.request : undefined;
    const eventId =
      request?.method === "sign_event" ? options.wasm.eventId(request.event) : undefined;
    const plain = displayFor(identity.client, options.userKey, request, eventId);
    const display = sharedClientMetadataWriter(options.api.protocol)
      ? withClaimedClient(plain, request)
      : plain;
    const input: Inbound = {
      options,
      context,
      job,
      outcome,
      share,
      key,
      identity,
      parsed,
      paramsHash,
      display,
      ...(own ? { madeAt: job.sync_head } : {}),
      ...(refused === undefined ? {} : { refused }),
      ...(request === undefined ? {} : { request }),
      ...(asking === undefined ? {} : { asking }),
    };
    const binding = await bindSharedRequest(context.jobs, job.job_id, job.lease, decoded.binding);
    const decided = await fromNewestLog(input, (fresh) =>
      binding.ownerJobId === job.job_id
        ? represent(fresh, decoded.legacyHash)
        : follow(fresh, binding.ownerJobId, binding.replayEventId),
    );
    if ("record" in decided) return execute(decided.input, decided.record);
    return "source" in decided ? republish(input, decided.source, decided.eventId) : decided;
  });
}

/** A decision that is in the log and may be carried out. */
interface Decided {
  input: Inbound;
  record: DecisionRecord;
}

/** An earlier answer that may be sent again. */
interface Replay {
  source: JobOutcome;
  eventId: string;
}

/**
 * Judges the request again, from nothing but the newer log, when another record came first. `judge` must not send a
 * signature share, or an effect that the next judgement could replace with another outcome. `republish` may send the
 * stored answer, because its only other outcome is to send nothing.
 */
async function fromNewestLog<T>(input: Inbound, judge: (fresh: Inbound) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each judgement reads the log the last one lost to
      return await judge({ ...input });
    } catch (error) {
      if (!(error instanceof LogMoved) || attempt === LOG_ATTEMPTS || leaseEnded(input))
        throw error;
    }
  }
}

function handedOn(input: Inbound): PermissionSnapshot | undefined {
  const { known } = input;
  input.known = undefined;
  return known;
}

async function stillHeld(log: PermissionLog, snapshot: PermissionSnapshot): Promise<boolean> {
  return (await log.holds?.(snapshot)) === true;
}

function leaseEnded({ context: { jobs }, job }: Inbound): boolean {
  return jobs.api.now() >= job.lease.expires_at;
}

async function follow(
  input: Inbound,
  owner: string,
  replay: string | undefined,
): Promise<PushResult | Replay> {
  if (replay === undefined) return { kind: "handled" };
  const {
    context: { jobs },
    options: { log },
    identity,
    job,
  } = input;
  const outcome = await jobs.outcome(owner);
  const snapshot = await current(log, job.sync_head);
  const decision = snapshot.currentRequest(identity.client, identity.requestId)?.original;
  if (decision !== undefined && decision.requestHash !== identity.requestHash) throw new NoReply();
  if (!mayRepublish(outcome, replay, snapshot, decision, { version: 2 })) throw new NoReply();
  return { source: outcome, eventId: replay };
}

async function republish(input: Inbound, source: JobOutcome, eventId: string): Promise<PushResult> {
  const {
    context: { jobs },
    options: { log },
    job,
    identity,
    display,
  } = input;
  await appendCandidate(input, {
    kind: "job_history",
    jobId: job.job_id,
    executionFence: job.lease.fence,
    responseEventId: eventId,
    jobDeadline: job.deadline,
    client: identity.client,
    display,
    mode: "replay",
    result: source.state === "expired_with_response" ? "error" : "ok",
  });
  const reply = await fromNewestLog(input, async () => {
    const latest = await current(log);
    const original = latest.currentRequest(identity.client, identity.requestId)?.original;
    // Refused now: nothing more is authorized, and the caller releases the lease.
    if (!mayRepublish(source, eventId, latest, original, { version: 2 })) throw new NoReply();
    return atHead(log, latest, async () => {
      await authorizeHead(jobs, job.job_id, job.lease, latest);
      return jobs.step(
        job.job_id,
        { step: "republish", lease: job.lease, response_event_id: eventId },
        "republished",
      );
    });
  });
  if (reply.event_id !== eventId) throw new NoReply();
  notify(input.options, "completed", job.job_id);
  return { kind: "republished", eventId };
}

/** A candidate gives no permission, so it may follow any record. The authorization after it reads that log. */
function appendCandidate(
  target: Inbound,
  record: Extract<ApprovalRecord, { kind: "job_history" }>,
): Promise<void> {
  const { log } = target.options;
  return fromNewestLog(target, async () => {
    // The append itself compares the head with the newest log of this device.
    const snapshot = handedOn(target) ?? (await current(log));
    const appended = await appendApproval(log, snapshot, record);
    if (appended === undefined) return;
    // The log confirmed that this very record is the one right after `snapshot`.
    if (snapshot.head.seq === target.madeAt) target.madeAt = appended.seq;
    target.known = appended.snapshot;
  });
}

/** The server refuses a step with `conflict` for several reasons. Only a newer log is a reason to judge again. */
async function atHead<T>(
  log: PermissionLog,
  { head }: PermissionSnapshot,
  step: () => Promise<T>,
): Promise<T> {
  try {
    return await step();
  } catch (error) {
    if (isApiError(error, "conflict") && (await current(log)).head.seq !== head.seq)
      throw new LogMoved();
    throw error;
  }
}

// oxlint-disable-next-line eslint/max-lines-per-function -- keep the order of the checks before a decision visible
async function represent(
  input: Inbound,
  legacyHash: string,
): Promise<PushResult | Decided | Replay> {
  const {
    options: { log },
    context: { jobs },
    job,
    identity,
  } = input;
  const snapshot = await permissionsFor(log, jobs, job.sync_head, identity);
  const prior = snapshot.currentRequest(identity.client, identity.requestId);
  if (prior !== undefined) {
    if (prior.original.jobId === job.job_id && prior.original.requestHash === identity.requestHash)
      return { input: approvedDisplay(input, snapshot, prior.original), record: prior.original };
    if (prior.original.requestHash !== legacyHash || prior.narrowed) throw new NoReply();
    const outcome = await jobs.outcome(prior.currentJobId);
    if (outcome.state !== "completed" || !hex32(outcome.response_event_id)) throw new NoReply();
    if (!mayRepublish(outcome, outcome.response_event_id, snapshot, prior.original, { version: 2 }))
      throw new NoReply();
    return { source: outcome, eventId: outcome.response_event_id };
  }

  const proposed = await proposedDecision(input, snapshot);
  if (proposed === "ask") return defer(input, snapshot);
  // The append names the head that was judged, so a decision never enters a newer log than its own. A client waits
  // only seconds for its answer: a lost race is judged again at once, not at the server's next delivery.
  let judged = snapshot;
  if (proposed.approvalSource !== undefined) {
    // Carrying out a press can add its own record first. The press must still stand after it.
    judged = await current(log);
    const selected = sharedChoice(
      judged,
      identity,
      input.outcome,
      displayHash(input.display),
      { version: 2 },
      jobs.api.now(),
    );
    if (
      selected.kind !== "ready" ||
      selected.source.choiceSeq !== proposed.approvalSource.choiceSeq
    )
      throw new LogMoved();
  }
  const changed = await log.appendDecision(judged, proposed);
  if (changed.result === "appended") {
    input.known = changed.snapshot;
    return { input, record: proposed };
  }
  // What took the secret or the request is in the newer log.
  if (
    changed.result === "behind" ||
    changed.result === "tag_taken" ||
    proposed.consumeSecret !== undefined
  )
    throw new LogMoved();
  throw new NoReply();
}

// oxlint-disable-next-line eslint/max-lines-per-function -- keep the policy order visible
async function proposedDecision(
  input: Inbound,
  snapshot: PermissionSnapshot,
): Promise<DecisionRecord | "ask"> {
  const {
    options,
    context: { jobs },
    job,
    identity,
    paramsHash,
    request,
    parsed,
    display,
    outcome,
  } = input;
  const base = { kind: "decision", ...identity } as const;
  if ("error" in parsed) return { ...base, decision: { kind: "deny", reason: parsed.error } };
  const wait = outcome.approval;
  if (
    parsed.request.method === "connect" &&
    !startsConnection(parsed.request, snapshot) &&
    (await activeSession(jobs, job, snapshot, options.signerKey, identity.client))
  ) {
    return { ...base, decision: { kind: "allow" } };
  }
  const now =
    parsed.request.method === "connect" && parsed.request.secret !== null
      ? await bunkerTime(jobs.api)
      : await decisionTime(jobs.api, request);
  const evaluated = sharedProposal(snapshot, identity.client, parsed.request, {
    now,
    userKey: options.userKey,
    relays: job.request.relays,
  });
  if (evaluated.kind === "deny") return { ...base, decision: evaluated };
  if (evaluated.kind === "wait") throw new NoReply();
  if (parsed.request.method === "connect" && parsed.request.secret !== null) {
    if (evaluated.pairing === undefined) throw new NoReply();
    // The user already chose this scope when the URI was made, so nothing is asked again.
    return {
      ...base,
      decision: { kind: "allow" },
      effect: { kind: "connect", permissionsV2: evaluated.pairing },
      consumeSecret: parsed.request.secret,
    };
  }
  if (evaluated.detail !== undefined && request?.method === "sign_event") {
    input.display = displayFor(
      identity.client,
      options.userKey,
      request,
      options.wasm.eventId(request.event),
      evaluated.detail,
    );
    if (!isDisplay(withBurstWarning(input.display), 2)) {
      input.display = display;
      return { ...base, decision: { kind: "deny", reason: "invalid_request" } };
    }
  }
  if (wait !== undefined) {
    const pending = snapshot.shared?.pendingApprovals.get(
      approvalKey({ jobId: job.job_id, approvalFence: wait.fence }),
    );
    const presented = input.display;
    // Continue a wait only with the display it recorded (L50: before or after the switch).
    const recorded =
      pending === undefined ? undefined : recordedDisplay(input, pending.record.displayHash);
    if (recorded !== undefined) input.display = recorded.display;
    const choice = sharedChoice(
      snapshot,
      identity,
      outcome,
      displayHash(input.display),
      { version: 2 },
      jobs.api.now(),
    );
    if (choice.kind === "waiting") throw new NoReply();
    if (choice.kind === "reconfirm") {
      // A new presentation uses this build's display, never an old choice with added values.
      input.display = recorded?.warned === true ? withBurstWarning(presented) : presented;
      return "ask";
    }
    return adopt(input, snapshot, choice.action, choice.source);
  }
  if (
    request !== undefined &&
    request.method !== "connect" &&
    (evaluated.kind === "ask" || request.method === "sign_event")
  ) {
    const permit = await matchShortPermit(
      snapshot,
      jobs,
      {
        ...identity,
        ...optionsKeys(options),
        method: request.method,
        paramsHash,
        clientGeneration: job.client_generation,
        sessionKnown: snapshot.clients.get(identity.client)?.connected === true,
        context: { version: 2 },
      },
      jobs.api.now(),
    );
    if (permit.kind === "wait") throw new NoReply();
    if (permit.kind === "allow")
      return { ...base, decision: { kind: "allow" }, onceSource: permit.source };
  }
  if (evaluated.kind === "ask") return "ask";
  if (
    request?.method === "sign_event" &&
    job.progress.user_signature === undefined &&
    !(await reserveSignature(input, request.event.kind, now))
  ) {
    input.display = withBurstWarning(input.display);
    return "ask";
  }
  return {
    ...base,
    decision: { kind: "allow" },
    ...(request?.method === "logout" ? { effect: { kind: "logout" } } : {}),
  };
}

/**
 * False: the limit is reached. Without an entry in its table nothing is signed, asked or refused: the claim is given
 * back, and a later push tries again.
 */
async function reserveSignature(
  { options, context: { jobs }, identity, job }: Inbound,
  eventKind: number,
  now: number,
): Promise<boolean> {
  const reserved = await reserveLocalSignature(
    options.db,
    [jobs.api.origin, options.accountId, jobs.api.signer?.publicKey ?? ""],
    { client: identity.client, eventKind, job: job.job_id },
    now,
    options.jobWriter,
  );
  if (reserved === "none") throw new NoReply();
  return reserved === "reserved";
}

/**
 * A saved manual decision resumes with the display it approved (L50): the wait and choice named by
 * its approval source must still verify for the same logical request. The display this build
 * would derive, with or without the claim, is not used for its history.
 */
function approvedDisplay(
  input: Inbound,
  snapshot: PermissionSnapshot,
  record: DecisionRecord,
): Inbound {
  const source = record.approvalSource;
  if (source === undefined) return input;
  const key = approvalKey(source);
  const pending = snapshot.shared?.pendingApprovals.get(key);
  const choice = snapshot.shared?.choices.get(key);
  if (
    pending === undefined ||
    choice === undefined ||
    source.jobId !== input.job.job_id ||
    !sameIdentity(input.identity, pending.record) ||
    !matchesSource(source, pending, choice)
  )
    throw new NoReply();
  input.display = pending.record.display;
  return input;
}

function recordedDisplay(
  { display, request }: Inbound,
  digest: string,
): { display: ApprovalDisplay; warned: boolean } | undefined {
  for (const variant of displayVariants(display, request)) {
    if (displayHash(variant) === digest) return { display: variant, warned: false };
    const warned = withBurstWarning(variant);
    if (displayHash(warned) === digest) return { display: warned, warned: true };
  }
  return undefined;
}

function withBurstWarning(display: ApprovalDisplay): ApprovalDisplay {
  return display.summary === undefined
    ? display
    : { ...display, summary: `${display.summary} · ${burstWarning}` };
}

// oxlint-disable-next-line eslint/max-lines-per-function -- validate and adopt a single verified choice
async function adopt(
  input: Inbound,
  snapshot: PermissionSnapshot,
  action: SharedSelection["action"],
  source: ApprovalSource,
): Promise<DecisionRecord | "ask"> {
  const {
    identity,
    context: { jobs },
    options,
    job,
    request,
    paramsHash,
  } = input;
  // A connection is never decided by an approval: its scope is chosen before the URI exists.
  if (request === undefined || request.method === "connect") throw new NoReply();
  const base = { kind: "decision", ...identity, approvalSource: source } as const;
  if (action === "deny") return { ...base, decision: { kind: "deny", reason: "approval_denied" } };
  const choice = snapshot.shared?.choices.get(approvalKey(source));
  if (choice === undefined) throw new NoReply();
  const selected: SharedSelection =
    choice.record.action === "once"
      ? { action: "once" }
      : {
          action: "always",
          ...(choice.record.peerWarningAccepted === true ? { peerWarningAccepted: true } : {}),
        };
  if (!validSelection(input.display, selected)) return "ask";
  if (action === "once" && snapshot.shared?.once.has(approvalKey(source)) !== true) {
    await appendApproval(options.log, snapshot, {
      ...source,
      ...optionsKeys(options),
      kind: "approval_once",
      client: identity.client,
      method: request.method,
      paramsHash,
      expiresAt: choice.createdAt + onceSeconds,
      clientGenerationAtClaim: job.client_generation,
    });
    // The permit is only usable after the outcome matches a successful history candidate.
    snapshot = await current(options.log);
    const reevaluated = sharedChoice(
      snapshot,
      identity,
      input.outcome,
      displayHash(input.display),
      { version: 2 },
      jobs.api.now(),
    );
    if (reevaluated.kind !== "ready" || reevaluated.source.choiceSeq !== source.choiceSeq)
      throw new LogMoved();
  }
  return {
    ...base,
    decision: { kind: "allow" },
    ...(action === "always" ? grant(request) : {}),
  };
}

function optionsKeys({ signerKey, userKey }: SignerOptions) {
  return { signerKey, userKey };
}

function grant(request: Nip46Request): Pick<DecisionRecord, "effect"> {
  if (request.method === "sign_event")
    return {
      effect: { kind: "grant", permissionsV2: { signKinds: [request.event.kind], crypto: [] } },
    };
  if ("peer" in request)
    return {
      effect: {
        kind: "grant",
        permissionsV2: { signKinds: [], crypto: [{ method: request.method, peer: request.peer }] },
      },
    };
  throw new NoReply();
}

const refusals = ["lease_lost", "job_closed", "not_found", "forbidden"] as const;

// oxlint-disable-next-line eslint/max-lines-per-function -- the wait in the log, its announcement and the server step stay in order
async function defer(input: Inbound, snapshot: PermissionSnapshot): Promise<PushResult> {
  const {
    context,
    options: { log, wasm },
    job,
    identity,
    key,
    share,
    display,
    outcome,
  } = input;
  const expiry = encryptedResponse(
    context,
    job,
    identity.client,
    identity.requestId,
    { error: "approval_deadline" },
    key,
  );
  const recorded = await appendApproval(log, snapshot, {
    kind: "approval_pending",
    ...identity,
    approvalFence: job.lease.fence,
    display,
    displayHash: displayHash(display),
    expiryResponseEventId: wasm.eventId(expiry),
    validUntilMax: outcome.approval === undefined ? job.deadline + 3600 : job.deadline,
  });
  if (recorded === undefined) throw new NoReply();
  input.asking?.({ fence: job.lease.fence, client: identity.client, display });
  try {
    const { approval } = await context.jobs.step(
      job.job_id,
      {
        step: "defer",
        lease: job.lease,
        expiry_response: expiry,
        ...signingParts(wasm, share, expiry, job.signer_commitment),
      },
      "deferred",
    );
    if (approval.fence !== job.lease.fence) throw new NoReply();
  } catch (error) {
    const observed = await context.jobs.outcome(job.job_id);
    if (observed.approval?.fence !== job.lease.fence) {
      // A reply that was only lost or late may still follow a recorded wait, so only a clear refusal ends it.
      if (refusals.some((code) => isApiError(error, code))) input.asking?.();
      throw error;
    }
  }
  notify(input.options, "deferred", job.job_id);
  return { kind: "deferred" };
}

// oxlint-disable-next-line eslint/max-lines-per-function -- the stage notifications mark each phase in order
async function execute(input: Inbound, record: DecisionRecord): Promise<PushResult> {
  // Only the live secret of a bunker URI connects here. The user sees which app used it only afterwards, so its
  // claimed name is always recorded. That needs no confirmed cutover: a reader without these records already stops
  // at the URI's own record.
  if (record.effect?.kind === "connect")
    input.display = withClaimedClient(input.display, input.request);
  const {
    options: { log, wasm },
    context,
    job,
    identity,
    key,
    share,
  } = input;
  const reconnect = confirmsSession(input.request, record);
  const display = reconnect ? { appName: input.display.appName, method: "connect" } : input.display;
  const initial = await authorizeLatest(input, record);
  notify(input.options, "signing", job.job_id);
  const answer =
    initial.kind === "deny" ? { error: initial.reason } : await performAuthorized(input, record);
  // An error is a refusal too, so it needs a lease of its own.
  if ("error" in answer && initial.kind === "allow") throw new ClaimSpent(false, answer.error);
  const response = encryptedResponse(
    context,
    job,
    identity.client,
    identity.requestId,
    answer,
    key,
  );
  notify(input.options, "signed", job.job_id);
  const outcome = "result" in answer ? "ok" : record.decision.kind === "deny" ? "denied" : "error";
  await appendCandidate(input, {
    kind: "job_history",
    jobId: job.job_id,
    executionFence: job.lease.fence,
    responseEventId: wasm.eventId(response),
    jobDeadline: job.deadline,
    client: identity.client,
    display:
      "error" in answer && answer.error === "request_expired" && display.eventKind !== undefined
        ? { ...display, summary: requestExpiredNotice }
        : display,
    mode: record.approvalSource === undefined ? "automatic" : "manual",
    result: outcome,
  });
  await authorizeLatest(input, record);
  const result = await completeResponse(
    context,
    job,
    identity.client,
    answer,
    share,
    response,
    (send) => carryOut(input, record, send),
  );
  notify(input.options, "completed", job.job_id);
  if (record.effect?.kind === "connect" || record.effect?.kind === "grant")
    await finalize(log, context.jobs, job.job_id);
  return {
    ...result,
    client: identity.client,
    display,
    automatic: record.approvalSource === undefined && !reconnect,
    pressed: record.approvalSource !== undefined,
    result: outcome,
    ...("result" in answer && record.effect?.kind === "connect" && "permissionsV2" in record.effect
      ? { paired: record.effect.permissionsV2 }
      : {}),
  };
}

function performAuthorized(input: Inbound, record: DecisionRecord): Answer | Promise<Answer> {
  const {
    request,
    context,
    job,
    options: { relayCandidates },
  } = input;
  if (request === undefined) return { error: "invalid_request" };
  const carry: Carry = (send) => carryOut(input, record, send);
  return perform({ ...context, carry }, job, request, [], relayCandidates ?? (() => []), (event) =>
    beforeSign(input, record, event),
  );
}

/**
 * Only a new claim, with new nonces and a new judgement, can go on. `ended`: the server closed the lease itself.
 * `overtaken`: it did so because the log had a newer record than the one that it authorized the effect for, and the
 * effect was not a refusal.
 */
class ClaimSpent extends NoReply {
  constructor(
    readonly ended: boolean,
    readonly refusal?: string,
    readonly overtaken = false,
  ) {
    super();
  }
}

/**
 * The run has no claim left. It lost each one to newer records of the log, and it had not decided on a refusal. So the
 * request itself is all right, and a new run can answer it: `overtaken` in the result.
 */
class Overtaken extends NoReply {}

/**
 * The server carries out an effect only at the head it authorized, and this device sends one only while that head is
 * still the newest that it has verified itself. When another record came first, only the same
 * outcome at the newer log sends the effect again. `send` repeats the same bytes, as after a lost reply, so a claim
 * never gives a second signature share. A refusal before the server used its nonce keeps the lease. A later one ends
 * it, and only a new claim goes on.
 */
async function carryOut<T>(
  input: Inbound,
  record: DecisionRecord,
  send: () => Promise<T>,
): Promise<T> {
  /* oxlint-disable eslint/no-await-in-loop -- one authorization, then one attempt */
  for (let attempt = 1; ; attempt += 1) {
    const before = input.authorized;
    let conflict: ApiFailure | undefined;
    // The page or another worker of this device may have verified a newer log since. That needs no word of the server.
    if (input.known !== undefined && (await stillHeld(input.options.log, input.known)))
      try {
        return await send();
      } catch (error) {
        if (!(error instanceof ApiFailure) || error.code !== "conflict") throw error;
        conflict = error;
      }
    if (attempt === LOG_ATTEMPTS || leaseEnded(input)) throw conflict ?? new NoReply();
    input.known = undefined;
    await authorizeLatest(input, record).catch((failure: unknown) => {
      if (!isApiError(failure, "lease_lost")) throw failure;
      // What it was about to do must not have been a refusal: a refusal is not repeated in this push.
      const allowed = before !== undefined && before.refusal === undefined;
      const moved = allowed && input.readTo !== undefined && input.readTo > before.seq;
      throw new ClaimSpent(true, undefined, conflict !== undefined && moved && !leaseEnded(input));
    });
    if (conflict !== undefined && input.authorized?.seq === before?.seq) throw conflict;
  }
  /* oxlint-enable eslint/no-await-in-loop */
}

async function beforeSign(
  input: Inbound,
  record: DecisionRecord,
  event: UnsignedNostrEvent,
): Promise<string | null> {
  const api = input.context.jobs.api;
  const timed = event.kind === 27235 || event.kind === 24242;
  if (record.approvalSource === undefined && record.onceSource === undefined) {
    const now = await signatureTime(api);
    if (timed && !u64(now)) throw new NoReply();
    if (!(await reserveSignature(input, event.kind, now))) return "signature_rate_limited_retry";
  }
  if (timed) {
    const rule = signRule(
      event,
      await signatureTime(api),
      input.options.userKey,
      input.job.request.relays,
    );
    if (rule.mode === "wait") throw new NoReply();
    if (rule.mode === "deny") return rule.reason;
  }
  return null;
}

/** Always asks the server: a device clock set back after an earlier answer would bring an expired URI back. */
async function bunkerTime(api: SignerOptions["api"]): Promise<number> {
  const fresh = await api.server().catch(() => null);
  return fresh === null ? Number.NaN : bunkerNow(api, fresh);
}

/** The time that the stored permissions of a signature, an encryption or a decryption are judged at. */
function decisionTime(
  api: SignerOptions["api"],
  request: Nip46Request | undefined,
): Promise<number> {
  return request !== undefined && (request.method === "sign_event" || "peer" in request)
    ? signatureTime(api)
    : Promise.resolve(Number.NaN);
}

async function signatureTime(api: SignerOptions["api"]): Promise<number> {
  if (!api.hasServerTime()) await api.server().catch(() => null);
  return api.hasServerTime() ? api.now() : Number.NaN;
}

/**
 * Judges the decision at the newest log, and only then lets the server authorize it for that head. One lease has one
 * outcome: an effect that was sent for the first one can still be on its way, even after its retry was answered, and
 * the server would carry it out under any later authorization of that lease. A changed outcome, or a refusal that may
 * meet the "allow" of another worker, writes nothing here. It needs a new claim, where the old effect meets a dead lease.
 */
function authorizeLatest(input: Inbound, record: DecisionRecord): Promise<EffectDecision> {
  const {
    options: { log },
    context: { jobs },
    job,
  } = input;
  return fromNewestLog(input, async () => {
    const known = handedOn(input);
    // `activeSession` gives up on this delivery when the session has changed, before the server compares the head. So a
    // confirmation is always judged from a real read: a block or a logout that came first is then in it, and is answered.
    const reuse =
      known !== undefined &&
      !confirmsSession(input.request, record) &&
      (await stillHeld(log, known));
    const snapshot = reuse ? known : await current(log);
    const judged = await judgeEffect(input, record, snapshot);
    const decision: EffectDecision =
      judged.kind === "allow" && input.refused !== undefined
        ? { kind: "deny", reason: input.refused }
        : judged;
    const refusal = decision.kind === "deny" ? decision.reason : undefined;
    if (
      (refusal !== undefined && mayMeetAllow(input, record, snapshot, judged)) ||
      (input.authorized !== undefined && input.authorized.refusal !== refusal)
    )
      throw new ClaimSpent(false, refusal ?? input.authorized?.refusal);
    input.readTo = snapshot.head.seq;
    await atHead(log, snapshot, () =>
      authorizeHead(
        jobs,
        job.job_id,
        job.lease,
        snapshot,
        // Also for a refusal of this run alone: a joined "allow" must not outlive its short permit.
        judged.kind === "allow" ? judged.validBefore : undefined,
      ),
    );
    input.authorized = { seq: snapshot.head.seq, refusal };
    input.known = snapshot;
    return decision;
  });
}

/**
 * Whether another worker of this device can have an "allow" on its way that a refusal on this lease would let through.
 * The server's authorization names a head, not an outcome. A plain claim can return a lease that others use, and others
 * can join a lease that this run made. A joined "allow" is harmless while the log still allows the effect. Once it does
 * not, the lease must be as new as that log. An expired permit does not move the log, and its refusal is authorized
 * without the deadline, so that lease must be newer than the expiry. For a recorded "deny" there is no "allow": the log
 * takes one decision.
 */
function mayMeetAllow(
  { madeAt, refused }: Inbound,
  record: DecisionRecord,
  { head }: PermissionSnapshot,
  judged: EffectDecision,
): boolean {
  if (record.decision.kind === "deny") return false;
  if (madeAt === undefined) return true;
  if (judged.kind === "allow") return false;
  return head.seq !== madeAt || (judged.reason === "approval_expired" && refused !== judged.reason);
}

/** Writes nothing, neither to the log nor to the server's job. */
async function judgeEffect(
  { options: { signerKey, userKey }, context: { jobs }, job, identity, request }: Inbound,
  record: DecisionRecord,
  snapshot: PermissionSnapshot,
): Promise<EffectDecision> {
  const sessionActive =
    !confirmsSession(request, record) ||
    (await activeSession(jobs, job, snapshot, signerKey, identity.client));
  const authorization = sharedEffect(
    snapshot,
    identity,
    { version: 2, clientGeneration: job.client_generation },
    jobs.api.now(),
  );
  if (authorization.kind === "allow" && !sessionActive)
    return { kind: "deny", reason: "not_connected" } as const;
  if (authorization.kind === "deny" || request === undefined) return authorization;
  if (request.method !== "sign_event" && !("peer" in request)) return authorization;
  const now = await decisionTime(jobs.api, request);
  const evaluated = sharedProposal(snapshot, identity.client, request, {
    now,
    userKey,
    relays: job.request.relays,
  });
  if (evaluated.kind === "deny") return evaluated;
  if (evaluated.kind === "wait") throw new NoReply();
  if (
    evaluated.kind !== "allow" &&
    record.approvalSource === undefined &&
    record.onceSource === undefined
  )
    return { kind: "deny", reason: "permission_changed" } as const;
  return authorization;
}

/** Undefined: the log already holds a record of this kind for it. */
export async function appendApproval(
  log: PermissionLog,
  snapshot: PermissionSnapshot,
  record: ApprovalRecord,
): Promise<Extract<AppendResult, { result: "appended" }> | undefined> {
  const reply = await log.appendApproval?.(snapshot, record);
  if (reply?.result === "appended") return reply;
  if (reply?.result === "tag_taken") return undefined;
  throw reply?.result === "behind" ? new LogMoved() : new NoReply();
}

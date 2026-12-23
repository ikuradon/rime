import type {
  JobClaim,
  JobClaimRequest,
  JobCompleted,
  JobCompletion,
  JobOutcome,
  JobRelease,
  JobStep,
  JobStepReply,
  Lease,
  LeaseRef,
  OutboundJob,
  StartOutboundRequest,
} from "@rime/api-types";
import type { ApiClient } from "../api/client.ts";
import { ApiFailure, isRecord } from "../api/error.ts";

export function hex32(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

export function counter(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

interface JobEnvelope {
  job_id: string;
  lease: Lease;
  deadline: number;
  signer_pair: string;
  signer_ecdh: string;
  signer_commitment: string;
  client_generation: number;
  sync_head: number;
}

export function consistentEnvelope(job: JobEnvelope): boolean {
  return (
    hex32(job.job_id) &&
    hex32(job.lease?.lease_id) &&
    counter(job.lease.fence) &&
    job.lease.fence > 0 &&
    counter(job.lease.expires_at) &&
    counter(job.deadline) &&
    job.lease.expires_at <= job.deadline &&
    hex32(job.signer_pair) &&
    opaque(job.signer_ecdh) &&
    opaque(job.signer_commitment) &&
    counter(job.client_generation) &&
    counter(job.sync_head)
  );
}

function opaque(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]+$/u.test(value);
}

/** Mirrors JobClaim::check_consistent and checks the encodings used by the device. */
export function consistentClaim(job: JobClaim): boolean {
  const progress: unknown = job.progress;
  if (!consistentEnvelope(job) || !hex32(job.user_pair) || !isRecord(progress)) return false;
  const signature = progress["user_signature"];
  return job.user_commitment === undefined
    ? isRecord(signature) &&
        hex32(signature["event_id"]) &&
        typeof signature["sig"] === "string" &&
        /^[0-9a-f]{128}$/u.test(signature["sig"])
    : opaque(job.user_commitment) && signature === undefined;
}

export function isApiError(error: unknown, code: ApiFailure["code"]): boolean {
  return error instanceof ApiFailure && error.code === code;
}

export class Jobs {
  constructor(readonly api: ApiClient) {}

  private target(id: string, action: string): string {
    if (!hex32(id)) throw new ApiFailure("invalid_request");
    return `/v1/jobs/${id}/${action}`;
  }

  claim(id: string, request: JobClaimRequest = {}): Promise<JobClaim> {
    return this.api.request("POST", this.target(id, "claim"), {
      ...request,
      ...(request.restart === undefined ? {} : { restart: leaseRef(request.restart) }),
    });
  }

  async step<S extends JobStepReply["step"]>(
    id: string,
    request: JobStep,
    response: S,
  ): Promise<Extract<JobStepReply, { step: S }>> {
    const reply = await this.post<JobStepReply>(this.target(id, "steps"), {
      ...request,
      lease: leaseRef(request.lease),
    });
    const tagged = (value: JobStepReply): value is Extract<JobStepReply, { step: S }> =>
      value.step === response;
    if (!tagged(reply)) throw new ApiFailure("invalid_response");
    return reply;
  }

  complete(id: string, request: JobCompletion): Promise<JobCompleted> {
    return this.post(this.target(id, "complete"), { ...request, lease: leaseRef(request.lease) });
  }

  outbound(request: StartOutboundRequest): Promise<OutboundJob> {
    return this.post("/v1/outbound", request);
  }

  async release(id: string, lease: LeaseRef): Promise<void> {
    try {
      const request: JobRelease = { lease: leaseRef(lease) };
      await this.api.request("POST", this.target(id, "release"), request);
    } catch {
      // The server expires the lease even if the release cannot be delivered.
    }
  }

  async outcome(id: string): Promise<JobOutcome> {
    const outcome = await this.api.request<JobOutcome>("GET", this.target(id, "outcome"));
    if (
      !isRecord(outcome) ||
      outcome.job_id !== id ||
      (!["open", "closed", "completed"].includes(outcome.state) &&
        (this.api.protocol !== 2 ||
          !["awaiting_approval", "expired_with_response"].includes(outcome.state))) ||
      typeof outcome.session_applied !== "boolean"
    ) {
      throw new ApiFailure("invalid_response");
    }
    if (this.api.protocol === 2 && !sharedOutcome(outcome))
      throw new ApiFailure("invalid_response");
    return outcome;
  }

  private async post<T>(target: string, request: object): Promise<T> {
    try {
      return await this.api.request<T>("POST", target, request);
    } catch (error) {
      if (!isApiError(error, "network")) throw error;
      // Preserve the same commitment, signature share and body on a lost reply.
      return this.api.request<T>("POST", target, request);
    }
  }
}

/** The outcome, or undefined when the server knows no such job: a private outbound job is only visible to its device. */
export async function knownOutcome(jobs: Jobs, id: string): Promise<JobOutcome | undefined> {
  try {
    return await jobs.outcome(id);
  } catch (error) {
    if (isApiError(error, "not_found")) return undefined;
    throw error;
  }
}

function sharedOutcome(outcome: JobOutcome): boolean {
  const {
    state,
    approval,
    approval_deadline,
    response_fence,
    response_event_id,
    lease_expires_at,
  } = outcome;
  if (lease_expires_at !== undefined && (!counter(lease_expires_at) || state !== "open"))
    return false;
  if (
    approval !== undefined &&
    (!isRecord(approval) ||
      !counter(approval.fence) ||
      approval.fence === 0 ||
      !counter(approval.deadline) ||
      approval.deadline === 0 ||
      (state !== "open" && state !== "awaiting_approval"))
  )
    return false;
  if (state === "awaiting_approval" && approval === undefined) return false;
  if (state === "expired_with_response") {
    return (
      counter(approval_deadline) &&
      counter(response_fence) &&
      hex32(response_event_id) &&
      !outcome.session_applied
    );
  }
  return (
    approval_deadline === undefined &&
    (response_fence === undefined ||
      (state === "completed" && counter(response_fence) && hex32(response_event_id)))
  );
}

function leaseRef({ lease_id, fence }: LeaseRef): LeaseRef {
  return { lease_id, fence };
}

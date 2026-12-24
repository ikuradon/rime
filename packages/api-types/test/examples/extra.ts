// Further positive forms (`<Type>.<case>.json`): contract states the maximal form cannot show.
import type * as api from "../../src/index.ts";

import {
  approval,
  blob,
  id,
  k2,
  k3,
  lease,
  pair,
  securityCursor,
  securityFact,
  securityGap,
  sig,
  unsigned,
} from "./common.ts";
import { single } from "./single.ts";
import { unions } from "./unions.ts";

/** Further positive forms of a type, as `<Type>.<case>.json`. */
export const extra = {
  /** From a server that does not name a lane yet. */
  "PushMessage.job_without_lane": {
    type: "job",
    job_id: id,
    account_id: id,
    deadline: 1_790_000_120,
  } satisfies api.PushMessage,
  "PushMessage.repair_start": {
    type: "devices_changed",
    account_id: id,
    repair_target_count: 3,
  } satisfies api.PushMessage,
  PairingEntry: { role: "d2", message: unions.PairingMessage.commit2 } satisfies api.PairingEntry,
  PairingMessages: {
    expires_at: 1_790_000_600,
    messages: [
      { role: "d2", message: unions.PairingMessage.commit2 },
      { role: "d1", message: unions.PairingMessage.commit1 },
      { role: "d1", message: unions.PairingMessage.cancel },
    ],
  } satisfies api.PairingMessages,
  "SecurityChange.system_actor": {
    ...securityFact,
    event_kind: "device_revoked",
    actor: null,
  } satisfies api.SecurityChange,
  SecurityChanges: {
    entries: [securityFact, securityGap],
    end_cursor: securityCursor,
    end_seq: 6,
    oldest_available_seq: 4,
  } satisfies api.SecurityChanges,
  "SecurityChanges.minimal": {
    entries: [],
    end_cursor: securityCursor,
    end_seq: 0,
  } satisfies api.SecurityChanges,
  // Maximal shape for §11. Real callers send one mode at a time.
  JobClaimRequest: { restart: lease, approval_fence: lease.fence } satisfies api.JobClaimRequest,
  "JobClaimRequest.minimal": {} satisfies api.JobClaimRequest,
  "JobClaimRequest.restart": { restart: lease } satisfies api.JobClaimRequest,
  "JobClaimRequest.resume_approval": { approval_fence: lease.fence } satisfies api.JobClaimRequest,
  "AppendSyncRecord.minimal": {
    op_id: id,
    record: single.AppendSyncRecord.record,
  } satisfies api.AppendSyncRecord,
  ApprovalWait: approval,
  "JobStep.authorize_minimal": {
    step: "authorize",
    lease,
    sync_head: { seq: 17, hash: id },
    member_version: 3,
  } satisfies api.JobStep,
  "JobStepReply.request_bound_minimal": {
    step: "request_bound",
    owner_job_id: id,
  } satisfies api.JobStepReply,
  // The §11 maximal shape checks optional fields. The live state below checks their combination.
  JobOutcome: {
    job_id: id,
    state: "open",
    lease_expires_at: 1_790_000_030,
    approval,
    approval_deadline: approval.deadline,
    response_fence: lease.fence,
    user_signature: { event_id: id, sig },
    response_event_id: id,
    session_applied: false,
  } satisfies api.JobOutcome,
  "JobOutcome.awaiting_approval": {
    job_id: id,
    state: "awaiting_approval",
    approval,
    session_applied: false,
  } satisfies api.JobOutcome,
  "JobOutcome.resuming_approval": {
    job_id: id,
    state: "open",
    approval,
    lease_expires_at: 1_790_000_290,
    session_applied: false,
  } satisfies api.JobOutcome,
  "JobOutcome.expired_with_response": {
    job_id: id,
    state: "expired_with_response",
    approval_deadline: approval.deadline,
    response_fence: approval.fence,
    response_event_id: id,
    session_applied: false,
  } satisfies api.JobOutcome,
  // Already signed by an earlier lease: the event, no commitment.
  "JobClaim.after_sign": {
    job_id: id,
    lease: single.JobClaim.lease,
    deadline: 1_790_000_120,
    request: single.JobClaim.request,
    signer_pair: pair,
    signer_ecdh: blob,
    signer_commitment: blob,
    user_pair: pair,
    progress: { user_signature: { event_id: id, sig }, ecdh_peer: k3 },
    client_generation: 3,
    sync_head: 17,
  } satisfies api.JobClaim,
  // An approved `connect`: `begin`, and never `end` with it.
  "JobCompletion.begin": {
    lease,
    response: { ...unsigned, pubkey: k2, kind: 24_133, tags: [["p", k3]] },
    device_commitment: blob,
    signature_share: blob,
    session: { begin: { client_generation: 3 } },
  } satisfies api.JobCompletion,
};

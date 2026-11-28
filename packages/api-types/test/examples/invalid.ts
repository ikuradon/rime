// Negative examples. Each `@ts-expect-error` fails the build if TypeScript
// accepts the value.
import type * as api from "../../src/index.ts";

import { id, k1, lease, securityFact, securityGap, unsigned } from "./common.ts";
import { extra } from "./extra.ts";
import { minimal, single } from "./single.ts";

// @ts-expect-error -- cancellation carries an empty value
const nonemptyCancel: api.PairingMessage = { kind: "cancel", value: "AA" };

// @ts-expect-error -- `null` for an optional field (senders omit it)
const nullInvite: api.CreateAccountRequest = { ...minimal.CreateAccountRequest, invite_code: null };
// @ts-expect-error -- a required field is missing
const noOpId: api.CreateAccountRequest = { device_key: k1, device_name: "iPhone" };
// @ts-expect-error -- unknown field
const extraField: api.ServerInfo = { ...single.ServerInfo, extra: true };
// @ts-expect-error -- unknown tag
const unknownStep: api.JobStep = { step: "sign_anything", lease };
// @ts-expect-error -- `restart` is omitted or names a lease and fence
const nullRestart: api.JobClaimRequest = { restart: null };
// @ts-expect-error -- the approval fence must be a number
const nullApprovalFence: api.JobClaimRequest = { approval_fence: null };
// @ts-expect-error -- suppress_push is omitted or boolean
const nullSuppressPush: api.AppendSyncRecord = { ...single.AppendSyncRecord, suppress_push: null };
// @ts-expect-error -- the old lease and fence are required
const booleanRestart: api.JobClaimRequest = { restart: true };
// @ts-expect-error -- `defer` needs the current lease
const deferNoLease: api.JobStep = { step: "defer" };
// @ts-expect-error -- the timeout event and signature share must be supplied
const deferWithoutExpiry: api.JobStep = { step: "defer", lease };
// @ts-expect-error -- authorization needs the verified log head
const authorizeWithoutHead: api.JobStep = { step: "authorize", lease, member_version: 3 };
// @ts-expect-error -- a log head alone cannot authenticate membership
const authorizeWithoutMember: api.JobStep = {
  step: "authorize",
  lease,
  sync_head: { seq: 17, hash: id },
};
// @ts-expect-error -- binding needs a separate content digest
const bindWithoutDigest: api.JobStep = { step: "bind_request", lease, request_key: id };
// @ts-expect-error -- a deadline is omitted or an integer
const nullApprovalDeadline: api.JobOutcome = { ...minimal.JobOutcome, approval_deadline: null };
const deferredNoDeadline: api.JobStepReply = {
  step: "deferred",
  // @ts-expect-error -- the reply needs the effective deadline
  approval: { fence: lease.fence },
};
// @ts-expect-error -- `approval` is omitted or contains the wait metadata
const nullApproval: api.JobOutcome = { ...minimal.JobOutcome, approval: null };
// @ts-expect-error -- storage_challenge needs its op_id
const noChallengeOp: api.EnrollmentMessage = { step: "storage_challenge" };
// @ts-expect-error -- `null` for an optional object
const nullSession: api.JobCompletion = { ...single.JobCompletion, session: null };
// @ts-expect-error -- revoked names the device
const revokedNoKey: api.PushMessage = { type: "revoked", account_id: id };
// @ts-expect-error -- old shape: kind at the top level instead of `spec`
const flatSpec: api.StartEnrollmentRequest = { op_id: id, kind: "dkg", purpose: "user" };
const oldSignStep = {
  step: "sign_user_event",
  lease,
  event: unsigned,
  device_commitment: "AQID",
  signature_share: "AQID",
} as const;
// @ts-expect-error -- old shape: the server no longer receives the A event, only its id
const fullUserEvent: api.JobStep = oldSignStep;
// @ts-expect-error -- `begin` must name the row generation
const bareBegin: api.JobCompletion = { ...single.JobCompletion, session: { begin: {} } };

const { actor: _actor, ...factWithoutActor } = securityFact;
// @ts-expect-error -- system actions must explicitly encode a null actor
const omittedActor: api.SecurityChange = factWithoutActor;
// @ts-expect-error -- the raw operation identifier must never be exposed
const extraOperation: api.SecurityChange = { ...securityFact, operation: id };
// @ts-expect-error -- missing outcomes only use the known reasons
const unknownGap: api.SecurityChange = { ...securityGap, reason: "unknown" };
// @ts-expect-error -- gap entries do not carry fact details
const extraGapField: api.SecurityChange = { ...securityGap, target: k1 };
// @ts-expect-error -- null is not a gap reason
const nullGapReason: api.SecurityChange = { ...securityGap, reason: null };
// @ts-expect-error -- unknown entry kind
const unknownSecurityKind: api.SecurityChange = { ...securityGap, kind: "unknown" };
// @ts-expect-error -- use the fact/gap tag, even when the event kind is known
const oldFactTag: api.SecurityChange = { ...securityFact, kind: "device_added" };
const { end_seq: _endSeq, ...pageWithoutEndSeq } = extra["SecurityChanges.minimal"];
// @ts-expect-error -- every page reports its end sequence
const omittedEndSeq: api.SecurityChanges = pageWithoutEndSeq;
const { end_cursor: _endCursor, ...pageWithoutEndCursor } = extra["SecurityChanges.minimal"];
// @ts-expect-error -- every page carries its resume cursor
const omittedEndCursor: api.SecurityChanges = pageWithoutEndCursor;
const extraPageField: api.SecurityChanges = {
  ...extra["SecurityChanges.minimal"],
  // @ts-expect-error -- the signed device determines the account
  account_id: id,
};
const nullEndCursor: api.SecurityChanges = {
  ...extra["SecurityChanges.minimal"],
  // @ts-expect-error -- the resume cursor must be a string
  end_cursor: null,
};
const nullOldest: api.SecurityChanges = {
  ...extra["SecurityChanges.minimal"],
  // @ts-expect-error -- the optional sequence is omitted or a number
  oldest_available_seq: null,
};

export const invalid = {
  "PairingMessage.nonempty_cancel": nonemptyCancel,
  "SecurityChange.omitted_actor": omittedActor,
  "SecurityChange.extra_operation": extraOperation,
  "SecurityChange.unknown_gap": unknownGap,
  "SecurityChange.gap_extra_field": extraGapField,
  "SecurityChange.gap_null_reason": nullGapReason,
  "SecurityChange.unknown_kind": unknownSecurityKind,
  "SecurityChange.old_fact_tag": oldFactTag,
  "SecurityChanges.missing_end_seq": omittedEndSeq,
  "SecurityChanges.missing_end_cursor": omittedEndCursor,
  "SecurityChanges.extra_field": extraPageField,
  "SecurityChanges.null_end_cursor": nullEndCursor,
  "SecurityChanges.null_oldest": nullOldest,
  "JobClaimRequest.null_restart": nullRestart,
  "JobClaimRequest.null_approval_fence": nullApprovalFence,
  "AppendSyncRecord.null_suppress_push": nullSuppressPush,
  "JobClaimRequest.boolean_restart": booleanRestart,
  "JobStep.defer_without_lease": deferNoLease,
  "JobStep.defer_without_expiry_response": deferWithoutExpiry,
  "JobStep.authorize_without_head": authorizeWithoutHead,
  "JobStep.authorize_without_member_version": authorizeWithoutMember,
  "JobStep.bind_request_without_digest": bindWithoutDigest,
  "JobOutcome.null_approval_deadline": nullApprovalDeadline,
  "JobStepReply.deferred_without_deadline": deferredNoDeadline,
  "JobOutcome.null_approval": nullApproval,
  "JobStep.sign_user_event_with_event": fullUserEvent,
  "JobCompletion.begin_without_generation": bareBegin,
  "CreateAccountRequest.null_invite": nullInvite,
  "CreateAccountRequest.missing_op_id": noOpId,
  "ServerInfo.extra_field": extraField,
  "JobStep.unknown_step": unknownStep,
  "EnrollmentMessage.storage_challenge_without_op_id": noChallengeOp,
  "JobCompletion.null_session": nullSession,
  "PushMessage.revoked_without_device_key": revokedNoKey,
  "StartEnrollmentRequest.flat_spec": flatSpec,
  // Rust only: TypeScript keeps these as plain strings; the device checks
  // them at runtime where it builds them.
  "CreateAccountResponse.uppercase_hex": { account_id: "AB".repeat(32) },
  "CreateAccountResponse.short_hex": { account_id: id.slice(2) },
  "NewDeviceBundle.padded_base64": { ...single.NewDeviceBundle, from_server: "AQ==" },
  "NewDeviceBundle.noncanonical_base64": { ...single.NewDeviceBundle, from_server: "AB" },
  "NewDeviceBundle.standard_alphabet": { ...single.NewDeviceBundle, from_server: "+/8" },
};

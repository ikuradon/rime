// Positive examples: maximal (every optional field) and minimal forms.
// oxlint-disable eslint/max-lines -- The wire records are kept together with their typed examples.
import type * as api from "../../src/index.ts";

import {
  blob,
  id,
  k1,
  k2,
  k3,
  lease,
  pair,
  point,
  request,
  sealed,
  sig,
  unsigned,
} from "./common.ts";

const transfer: api.TransferInfo = {
  transfer_id: id,
  user_key: k1,
  state: "pending",
  requested_at: 1_790_000_000,
  effective_at: 1_790_259_200,
  expires_at: 1_790_345_600,
};

const syncRecord: api.SyncRecord = {
  header: {
    account_id: id,
    seq: 18,
    prev_hash: id,
    author_key: k1,
    created_at: 1_790_000_000,
    epoch: 2,
    unique_tags: [pair],
    ciphertext_hash: id,
    sig,
  },
  ciphertext: blob,
};

export const single = {
  ApiError: {
    error: { code: "rate_limited", message: "slow down", retry_after_ms: 1000 },
  } satisfies api.ApiError,
  ServerInfo: {
    api_version: 1,
    server_version: "0.1.0",
    registration: "invite",
    vapid_public_key: blob,
    relay_url: "wss://rime.example/relay",
    server_time: 1_790_000_000,
  } satisfies api.ServerInfo,
  CreateAccountRequest: {
    op_id: id,
    device_key: k1,
    device_name: "iPhone",
    invite_code: "WELCOME-1",
  } satisfies api.CreateAccountRequest,
  CreateAccountResponse: { account_id: id } satisfies api.CreateAccountResponse,
  DeviceList: {
    repair_target_count: 3,
    account_id: id,
    user_key: k1,
    signer_key: k2,
    current_kit_generation: 2,
    devices: [
      {
        device_key: k3,
        name: "Recovery kit",
        kind: "recovery_kit",
        state: "revocation_pending",
        created_at: 1_790_000_000,
        kit_generation: 2,
        revocation_at: 1_790_259_200,
        pairs: [{ pair_id: pair, purpose: "user", state: "active", device_share: point }],
      },
    ],
  } satisfies api.DeviceList,
  RevokeDeviceResponse: {
    state: "revoked",
    effective_at: 1_790_000_000,
    revoked_pairs: [pair],
  } satisfies api.RevokeDeviceResponse,
  RevocationNotice: {
    account_id: id,
    device_key: k3,
    revoked_pairs: [pair],
    revoked_at: 1_790_000_000,
  } satisfies api.RevocationNotice,
  PairingInvite: {
    v: 1,
    server: "https://rime.example",
    device_key: k3,
    pairing_secret: blob,
  } satisfies api.PairingInvite,
  EnrollmentTicket: {
    enrollment_id: id,
    account_id: id,
    purpose: "signer",
    expires_at: 1_790_000_600,
    start: { kind: "dkg" },
  } satisfies api.EnrollmentTicket,
  NewDeviceBundle: {
    enrollment_id: id,
    sealed_from_source: sealed,
    from_server: blob,
  } satisfies api.NewDeviceBundle,
  PendingEnrollments: {
    enrollments: [
      {
        enrollment_id: id,
        purpose: "user",
        bundle_ready: true,
        expires_at: 1_790_000_600,
        kit_generation: 3,
      },
    ],
  } satisfies api.PendingEnrollments,
  JobClaim: {
    job_id: id,
    lease: { lease_id: id, fence: 2, expires_at: 1_790_000_030 },
    deadline: 1_790_000_120,
    request: { event: request, relays: ["wss://rime.example/relay", "wss://relay.example"] },
    signer_pair: pair,
    signer_ecdh: blob,
    signer_commitment: blob,
    user_pair: pair,
    // Not signed yet: a commitment, no event (`check_consistent`).
    user_commitment: blob,
    progress: { ecdh_peer: k3 },
    client_generation: 3,
    sync_head: 17,
  } satisfies api.JobClaim,
  JobCompletion: {
    lease,
    response: { ...unsigned, pubkey: k2, kind: 24_133, tags: [["p", k3]] },
    device_commitment: blob,
    signature_share: blob,
    session: { relays: ["wss://relay.example"], end: "logout" },
  } satisfies api.JobCompletion,
  JobCompleted: { event_id: id } satisfies api.JobCompleted,
  StartSessionRequest: {
    op_id: id,
    account_id: id,
    client_key: k3,
    expected_generation: 3,
  } satisfies api.StartSessionRequest,
  EndSessionRequest: {
    op_id: id,
    account_id: id,
    client_key: k3,
    end: "block",
    expected_generation: 3,
  } satisfies api.EndSessionRequest,
  ClientSession: {
    client_key: k3,
    signer_key: k2,
    state: "known",
    generation: 4,
    updated_at: 1_790_000_000,
    updated_by: k1,
  } satisfies api.ClientSession,
  JobRelease: { lease } satisfies api.JobRelease,
  ClientSessionList: {
    sessions: [
      {
        client_key: k3,
        signer_key: k2,
        state: "blocked",
        generation: 5,
        updated_at: 1_790_000_100,
        updated_by: k1,
      },
    ],
  } satisfies api.ClientSessionList,
  StartOutboundRequest: {
    op_id: id,
    account_id: id,
    client_key: k3,
  } satisfies api.StartOutboundRequest,
  OutboundJob: {
    job_id: id,
    lease: { lease_id: id, fence: 1, expires_at: 1_790_000_030 },
    deadline: 1_790_000_120,
    signer_pair: pair,
    signer_ecdh: blob,
    signer_commitment: blob,
    client_generation: 0,
    sync_head: 17,
  } satisfies api.OutboundJob,
  TakeoverRequest: {
    op_id: id,
    proof: blob,
    expires_at: 1_790_003_600,
  } satisfies api.TakeoverRequest,
  TakeoverTicket: { enrollment_id: id, transfer } satisfies api.TakeoverTicket,
  TransferList: {
    outgoing: [{ ...transfer, state: "cancelled" }],
    incoming: [transfer],
  } satisfies api.TransferList,
  PublishEpoch: {
    op_id: id,
    epoch: 3,
    member_version: 7,
    base: { seq: 18, hash: id },
    candidate: pair,
    part_count: 2,
    parts_root: id,
    wrap_count: 1,
    wraps_root: id,
    checkpoint: { ...syncRecord.header, seq: 19, epoch: 3, unique_tags: [] },
  } satisfies api.PublishEpoch,
  EpochPart: {
    epoch: 3,
    member_version: 7,
    base: { seq: 18, hash: id },
    candidate: pair,
    index: 0,
    total: 2,
    data: blob,
    unique_tags: [pair],
  } satisfies api.EpochPart,
  EpochWraps: {
    epoch: 3,
    member_version: 7,
    base: { seq: 18, hash: id },
    candidate: pair,
    wraps: [{ epoch: 3, recipient_key: k3, sender_key: k1, sealed: blob }],
  } satisfies api.EpochWraps,
  EpochStaged: {
    candidate: pair,
    parts_received: 1,
    parts_missing: [1],
    wraps_received: 1,
  } satisfies api.EpochStaged,
  AppendSyncRecord: {
    op_id: id,
    record: syncRecord,
    suppress_push: true,
  } satisfies api.AppendSyncRecord,
  SyncRecords: {
    records: [{ kind: "record", record: syncRecord }],
    head: { seq: 18, hash: id },
  } satisfies api.SyncRecords,
  SyncKeyWraps: {
    wraps: [{ epoch: 2, recipient_key: k3, sender_key: k1, sealed: blob }],
  } satisfies api.SyncKeyWraps,
  PutPushSubscription: {
    subscription: {
      endpoint: "https://push.example/abc",
      keys: { p256dh: blob, auth: blob },
    },
  } satisfies api.PutPushSubscription,
  PutPushProbe: { delay_minutes: 5, variant: "v0" } satisfies api.PutPushProbe,
  PushProbeReservation: {
    reservation_id: "b5529ad7-c06f-46c8-8db4-3f4779c1321c",
    variant: "v0",
    reserved_at: 1_790_000_000,
    send_at: 1_790_000_300,
    expires_at: 1_790_000_600,
  } satisfies api.PushProbeReservation,
  PushProbeStatus: {} satisfies api.PushProbeStatus,
};

export const minimal = {
  ApiError: { error: { code: "internal", message: "" } } satisfies api.ApiError,
  CreateAccountRequest: {
    op_id: id,
    device_key: k1,
    device_name: "iPhone",
  } satisfies api.CreateAccountRequest,
  DeviceList: {
    account_id: id,
    user_key: k1,
    signer_key: k2,
    devices: [
      {
        device_key: k3,
        name: "iPhone",
        kind: "browser",
        state: "active",
        created_at: 0,
        pairs: [],
      },
    ],
  } satisfies api.DeviceList,
  JobClaim: {
    job_id: id,
    lease: single.JobClaim.lease,
    deadline: 1_790_000_120,
    request: single.JobClaim.request,
    signer_pair: pair,
    signer_ecdh: blob,
    signer_commitment: blob,
    user_pair: pair,
    user_commitment: blob,
    progress: {},
    client_generation: 0,
    sync_head: 0,
  } satisfies api.JobClaim,
  JobCompletion: { ...single.JobCompletion, session: {} } satisfies api.JobCompletion,
  JobOutcome: { job_id: id, state: "closed", session_applied: false } satisfies api.JobOutcome,
};

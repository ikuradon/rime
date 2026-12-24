// Positive examples: every union variant and every string enum value.
import type * as api from "../../src/index.ts";

import {
  approval,
  blob,
  id,
  k1,
  k2,
  k3,
  lease,
  pair,
  point,
  sealed,
  securityFact,
  securityGap,
  sig,
  unsigned,
} from "./common.ts";

/** One example per variant of a union tagged by `K`. */
export type Variants<U, K extends keyof U> = {
  [T in U[K] & string]: Extract<U, Record<K, T>>;
};

/** Every value of a string enum, as a set. */
type All<E extends string> = Record<E, true>;

export const unions = {
  PairingMessage: {
    commit1: { kind: "commit1", value: "A".repeat(43) },
    commit2: { kind: "commit2", value: "A".repeat(43) },
    open1: { kind: "open1", value: "A".repeat(243) },
    open2: { kind: "open2", value: "A".repeat(152) },
    confirm1: { kind: "confirm1", value: "A".repeat(43) },
    confirm2: { kind: "confirm2", value: "A".repeat(43) },
    cancel: { kind: "cancel", value: "" },
  } satisfies Variants<api.PairingMessage, "kind">,
  SecurityChange: {
    fact: securityFact,
    gap: securityGap,
  } satisfies Variants<api.SecurityChange, "kind">,
  StartEnrollmentRequest: {
    // The spec is carried as `spec`; one file is enough for the wrapper.
    with_op_id: { op_id: id, spec: { kind: "dkg", purpose: "user" } },
  } satisfies Record<string, api.StartEnrollmentRequest>,
  EnrollmentSpec: {
    dkg: { kind: "dkg", purpose: "user" },
    import: { kind: "import" },
    reshare: {
      kind: "reshare",
      purpose: "user",
      source_pair: pair,
      new_device_key: k3,
      new_device_name: "Laptop",
      new_device_kind: "browser",
      known_shares_digest: id,
    },
  } satisfies Variants<api.EnrollmentSpec, "kind">,
  EnrollmentStart: {
    dkg: { kind: "dkg" },
    import: { kind: "import" },
    reshare: {
      kind: "reshare",
      group_key: k1,
      server_commitment: blob,
      known_device_shares: [point],
    },
  } satisfies Variants<api.EnrollmentStart, "kind">,
  EnrollmentMessage: {
    dkg_round1: { step: "dkg_round1", device_package: blob },
    dkg_round2: { step: "dkg_round2", device_package: blob },
    import_shares: { step: "import_shares", for_server: blob },
    reshare_contribution: {
      step: "reshare_contribution",
      for_server: blob,
      sealed_for_new_device: sealed,
    },
    storage_challenge: { step: "storage_challenge", op_id: id },
    storage_check: { step: "storage_check", challenge_id: id, check: blob },
    cancel: { step: "cancel" },
  } satisfies Variants<api.EnrollmentMessage, "step">,
  EnrollmentReply: {
    dkg_round1: { step: "dkg_round1", server_package: blob },
    dkg_round2: { step: "dkg_round2", server_package: blob },
    accepted: { step: "accepted", pair_id: pair },
    storage_challenge: { step: "storage_challenge", challenge_id: id, challenge: blob },
    active: { step: "active", pair_id: pair },
    cancelled: { step: "cancelled" },
  } satisfies Variants<api.EnrollmentReply, "step">,
  JobStep: {
    bind_request: { step: "bind_request", lease, request_key: k1, request_digest: k3 },
    defer: {
      step: "defer",
      lease,
      expiry_response: { ...unsigned, pubkey: k2, kind: 24_133, tags: [["p", k3]], content: blob },
      device_commitment: blob,
      signature_share: blob,
    },
    authorize: {
      step: "authorize",
      lease,
      sync_head: { seq: 17, hash: id },
      member_version: 3,
      valid_before: 1_790_000_300,
    },
    renew_lease: { step: "renew_lease", lease },
    ecdh_partial: { step: "ecdh_partial", lease, peer: k3 },
    republish: { step: "republish", lease, response_event_id: id },
    prepare_relays: {
      step: "prepare_relays",
      lease,
      relays: ["wss://relay.example", "wss://down.example"],
    },
    sign_user_event: {
      step: "sign_user_event",
      lease,
      event_id: id,
      device_commitment: blob,
      signature_share: blob,
    },
  } satisfies Variants<api.JobStep, "step">,
  JobStepReply: {
    request_bound: { step: "request_bound", owner_job_id: k1, replay_event_id: id },
    authorized: { step: "authorized" },
    deferred: { step: "deferred", approval },
    renew_lease: {
      step: "renew_lease",
      lease: { lease_id: id, fence: 2, expires_at: 1_790_000_060 },
    },
    ecdh_partial: { step: "ecdh_partial", partial: blob },
    prepare_relays: {
      step: "prepare_relays",
      ready: ["wss://relay.example"],
      failed: ["wss://down.example"],
      rejected: ["wss://10.0.0.1"],
    },
    sign_user_event: { step: "sign_user_event", signature: { event_id: id, sig } },
    republished: { step: "republished", event_id: id },
  } satisfies Variants<api.JobStepReply, "step">,
  SyncEntry: {
    record: {
      kind: "record",
      record: {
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
      },
    },
    checkpoint: {
      kind: "checkpoint",
      header: {
        account_id: id,
        seq: 19,
        prev_hash: id,
        author_key: k1,
        created_at: 1_790_000_000,
        epoch: 3,
        unique_tags: [],
        ciphertext_hash: id,
        sig,
      },
      checkpoint: {
        epoch: 3,
        member_version: 7,
        base: { seq: 18, hash: id },
        candidate: pair,
        part_count: 2,
        wrap_count: 1,
        wraps_root: id,
      },
    },
  } satisfies Variants<api.SyncEntry, "kind">,
  AppendSyncReply: {
    appended: { result: "appended", seq: 18 },
    behind: { result: "behind", head: 19 },
    tag_taken: { result: "tag_taken", seq: 12 },
    rotation_required: { result: "rotation_required", member_version: 7 },
  } satisfies Variants<api.AppendSyncReply, "result">,
  PushMessage: {
    notification_probe: {
      type: "notification_probe",
      variant: "v0",
      reservation_id: "b5529ad7-c06f-46c8-8db4-3f4779c1321c",
    },
    job: { type: "job", job_id: id, account_id: id, deadline: 1_790_000_120, lane: k1 },
    enrollment: { type: "enrollment", enrollment_id: id },
    devices_changed: { type: "devices_changed", account_id: id },
    sync: { type: "sync", account_id: id, head: 18 },
    revoked: { type: "revoked", account_id: id, device_key: k3 },
  } satisfies Variants<api.PushMessage, "type">,
};

export const enums = {
  PushProbeVariant: {
    v0: true,
    v1: true,
    v2: true,
    v3: true,
    v4: true,
    v5_1: true,
    v5_3: true,
    v5_5: true,
    v6: true,
    v7: true,
    v8: true,
  } satisfies All<api.PushProbeVariant>,
  PairingKind: {
    commit1: true,
    commit2: true,
    open1: true,
    open2: true,
    confirm1: true,
    confirm2: true,
    cancel: true,
  } satisfies All<api.PairingKind>,
  PairingRole: { d1: true, d2: true } satisfies All<api.PairingRole>,
  SecurityEventKind: {
    device_added: true,
    device_revoked: true,
    key_imported: true,
    transfer_in: true,
    transfer_out: true,
  } satisfies Record<api.SecurityEventKind, true>,
  SecurityGapReason: {
    retention: true,
    unresolved_restore: true,
  } satisfies Record<api.SecurityGapReason, true>,
  ErrorCode: {
    bad_request: true,
    unauthorized: true,
    forbidden: true,
    not_found: true,
    conflict: true,
    registration_closed: true,
    invite_invalid: true,
    enrollment_closed: true,
    key_in_use: true,
    check_failed: true,
    lease_lost: true,
    job_closed: true,
    rate_limited: true,
    unavailable: true,
    internal: true,
  } satisfies All<api.ErrorCode>,
  Registration: { invite: true, open: true, closed: true } satisfies All<api.Registration>,
  KeyPurpose: { user: true, signer: true } satisfies All<api.KeyPurpose>,
  DeviceKind: { browser: true, recovery_kit: true } satisfies All<api.DeviceKind>,
  PairState: { pending: true, active: true, revoked: true } satisfies All<api.PairState>,
  DeviceState: {
    enrolling: true,
    active: true,
    revocation_pending: true,
    revoked: true,
  } satisfies All<api.DeviceState>,
  SessionEnd: { logout: true, block: true } satisfies All<api.SessionEnd>,
  TransferState: {
    pending: true,
    completed: true,
    cancelled: true,
    expired: true,
  } satisfies All<api.TransferState>,
  JobOutcomeState: {
    open: true,
    awaiting_approval: true,
    completed: true,
    expired_with_response: true,
    closed: true,
  } satisfies All<api.JobOutcomeState>,
  ClientState: { known: true, logged_out: true, blocked: true } satisfies All<api.ClientState>,
};

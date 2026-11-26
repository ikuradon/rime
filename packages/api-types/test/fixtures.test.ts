// Drift check between these types and `crates/rime-api` (Rust).
//
// Every type has a typed example below (every variant of every union, every
// value of every string enum). This test checks that the examples equal the
// JSON files in `fixtures/`, and that there is no fixture without an
// example. `crates/rime-api/tests/fixtures.rs` parses the same files with
// the Rust types (unknown fields refused) and checks that they serialize
// back unchanged. A field or variant that exists on one side only fails one
// of the two tests.
//
// `RIME_UPDATE_FIXTURES=1 pnpm --filter @rime/api-types test` rewrites the
// files from the examples (then run `just fix` to format them).
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, test } from "vite-plus/test";

import type * as api from "../src/index.ts";

const dir = new URL("../fixtures/", import.meta.url);

/** One example per variant of a union tagged by `K`. */
type Variants<U, K extends keyof U> = {
  [T in U[K] & string]: Extract<U, Record<K, T>>;
};

/** Every value of a string enum, as a set. */
type All<E extends string> = Record<E, true>;

const k1 = "11".repeat(32);
const k2 = "22".repeat(32);
const k3 = "33".repeat(32);
const id = "44".repeat(32);
const pair = "55".repeat(32);
const point = `02${"66".repeat(32)}`;
const sig = "77".repeat(64);
const blob = "AQID";
const lease: api.LeaseRef = { lease_id: id, fence: 2 };
const unsigned: api.UnsignedNostrEvent = {
  pubkey: k1,
  created_at: 1_790_000_000,
  kind: 1,
  tags: [["p", k2]],
  content: "hello",
};
const signed: api.NostrEvent = { id, sig, ...unsigned };
const request: api.NostrEvent = {
  id,
  pubkey: k3,
  created_at: 1_790_000_000,
  kind: 24_133,
  tags: [["p", k2]],
  content: "encrypted",
  sig,
};
const sealed: api.SealedBox = { v: 1, sender_key: k1, ciphertext: blob };

const single = {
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
    device_key: k1,
    device_name: "iPhone",
    invite_code: "WELCOME-1",
  } satisfies api.CreateAccountRequest,
  CreateAccountResponse: { account_id: id } satisfies api.CreateAccountResponse,
  DeviceList: {
    account_id: id,
    user_key: k1,
    signer_key: k2,
    devices: [
      {
        device_key: k3,
        name: "iPhone",
        kind: "browser",
        created_at: 1_790_000_000,
        pairs: [{ pair_id: pair, purpose: "user", state: "active", device_share: point }],
      },
    ],
  } satisfies api.DeviceList,
  RevokeDeviceResponse: { revoked_pairs: [pair] } satisfies api.RevokeDeviceResponse,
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
      { enrollment_id: id, purpose: "user", bundle_ready: true, expires_at: 1_790_000_600 },
    ],
  } satisfies api.PendingEnrollments,
  JobClaimRequest: {} satisfies api.JobClaimRequest,
  JobClaim: {
    job_id: id,
    lease: { lease_id: id, fence: 2, expires_at: 1_790_000_030 },
    deadline: 1_790_000_120,
    request: { event: request, relays: ["wss://rime.example/relay", "wss://relay.example"] },
    signer_pair: pair,
    signer_ecdh: blob,
    signer_commitment: blob,
    user_pair: pair,
    user_commitment: blob,
  } satisfies api.JobClaim,
  JobCompletion: {
    lease,
    response: { ...unsigned, pubkey: k2, kind: 24_133, tags: [["p", k3]] },
    device_commitment: blob,
    signature_share: blob,
    session: { relays: ["wss://relay.example"], ended: false },
  } satisfies api.JobCompletion,
  JobCompleted: { event_id: id } satisfies api.JobCompleted,
  JobRelease: { lease } satisfies api.JobRelease,
  PutPushSubscription: {
    subscription: {
      endpoint: "https://push.example/abc",
      keys: { p256dh: blob, auth: blob },
    },
  } satisfies api.PutPushSubscription,
};

const unions = {
  StartEnrollmentRequest: {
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
  } satisfies Variants<api.StartEnrollmentRequest, "kind">,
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
    storage_challenge: { step: "storage_challenge" },
    storage_check: { step: "storage_check", check: blob },
    cancel: { step: "cancel" },
  } satisfies Variants<api.EnrollmentMessage, "step">,
  EnrollmentReply: {
    dkg_round1: { step: "dkg_round1", server_package: blob },
    dkg_round2: { step: "dkg_round2", server_package: blob },
    accepted: { step: "accepted", pair_id: pair },
    storage_challenge: { step: "storage_challenge", challenge: blob },
    active: { step: "active", pair_id: pair },
    cancelled: { step: "cancelled" },
  } satisfies Variants<api.EnrollmentReply, "step">,
  JobStep: {
    renew_lease: { step: "renew_lease", lease },
    ecdh_partial: { step: "ecdh_partial", lease, peer: k3 },
    sign_user_event: {
      step: "sign_user_event",
      lease,
      event: unsigned,
      device_commitment: blob,
      signature_share: blob,
    },
  } satisfies Variants<api.JobStep, "step">,
  JobStepReply: {
    renew_lease: {
      step: "renew_lease",
      lease: { lease_id: id, fence: 2, expires_at: 1_790_000_060 },
    },
    ecdh_partial: { step: "ecdh_partial", partial: blob },
    sign_user_event: { step: "sign_user_event", event: signed },
  } satisfies Variants<api.JobStepReply, "step">,
  PushMessage: {
    job: { type: "job", job_id: id, account_id: id, deadline: 1_790_000_120 },
    enrollment: { type: "enrollment", enrollment_id: id },
    revoked: { type: "revoked", account_id: id },
  } satisfies Variants<api.PushMessage, "type">,
};

const enums = {
  ErrorCode: {
    bad_request: true,
    unauthorized: true,
    forbidden: true,
    not_found: true,
    conflict: true,
    registration_closed: true,
    invite_invalid: true,
    enrollment_closed: true,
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
};

/** File name → expected JSON value. */
function expected(): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const [name, value] of Object.entries(single)) {
    out.set(`${name}.json`, value);
  }
  for (const [name, variants] of Object.entries(unions)) {
    for (const [tag, value] of Object.entries(variants)) {
      out.set(`${name}.${tag}.json`, value);
    }
  }
  for (const [name, values] of Object.entries(enums)) {
    out.set(`${name}.json`, Object.keys(values).toSorted());
  }
  return out;
}

const examples = expected();

if (process.env["RIME_UPDATE_FIXTURES"] === "1") {
  for (const [file, value] of examples) {
    writeFileSync(new URL(file, dir), `${JSON.stringify(value, undefined, 2)}\n`);
  }
}

describe("fixtures match the TypeScript types", () => {
  test("every fixture has an example and every example a fixture", () => {
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .toSorted();
    expect(files).toStrictEqual([...examples.keys()].toSorted());
  });

  test.each([...examples])("%s", (file, value) => {
    const fixture: unknown = JSON.parse(readFileSync(new URL(file, dir), "utf8"));
    expect(fixture).toStrictEqual(value);
  });
});

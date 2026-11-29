// Enrollments (see `crates/rime-api/src/enrollment.rs`).

import type { DeviceKind, KeyPurpose } from "./account.ts";
import type { B64, Hex32, Hex33 } from "./encoding.ts";
import type { SealedBox } from "./pairing.ts";
/** `POST /v1/enrollments`. */
export interface StartEnrollmentRequest {
  /** Random: a retry gets the same ticket, a new id a new enrollment. */
  op_id: Hex32;
  spec: EnrollmentSpec;
}

/** What an enrollment produces. */
export type EnrollmentSpec =
  | { kind: "dkg"; purpose: KeyPurpose }
  | { kind: "import" }
  | {
      kind: "reshare";
      purpose: KeyPurpose;
      source_pair: Hex32;
      /** From the new device's QR code, never from the server. */
      new_device_key: Hex32;
      new_device_name: string;
      new_device_kind: DeviceKind;
      known_shares_digest: Hex32;
    };

/** Per-kind data for the first step. */
export type EnrollmentStart =
  | { kind: "dkg" }
  | { kind: "import" }
  | {
      kind: "reshare";
      group_key: Hex32;
      server_commitment: B64;
      known_device_shares: Hex33[];
    };

/** Answer to `StartEnrollmentRequest`. */
export interface EnrollmentTicket {
  enrollment_id: Hex32;
  account_id: Hex32;
  purpose: KeyPurpose;
  expires_at: number;
  start: EnrollmentStart;
}

/** `POST /v1/enrollments/{enrollment_id}/messages`. */
export type EnrollmentMessage =
  | { step: "dkg_round1"; device_package: B64 }
  /** `device_package` is secret (to the server). */
  | { step: "dkg_round2"; device_package: B64 }
  /** `for_server` is secret (to the server). */
  | { step: "import_shares"; for_server: B64 }
  /** `for_server` is secret (to the server). */
  | { step: "reshare_contribution"; for_server: B64; sealed_for_new_device: SealedBox }
  /** A new `op_id` asks for a new challenge; the same one re-fetches it. */
  | { step: "storage_challenge"; op_id: Hex32 }
  /** Answers the challenge `challenge_id`; only the outstanding one is processed. */
  | { step: "storage_check"; challenge_id: Hex32; check: B64 }
  | { step: "cancel" };

/** Answer to an `EnrollmentMessage`. */
export type EnrollmentReply =
  | { step: "dkg_round1"; server_package: B64 }
  /** `server_package` is secret (to the device). */
  | { step: "dkg_round2"; server_package: B64 }
  | { step: "accepted"; pair_id: Hex32 }
  | { step: "storage_challenge"; challenge_id: Hex32; challenge: B64 }
  /**
   * `GET /v1/enrollments/{enrollment_id}/status` returns this variant for the
   * original active donor of an active browser reshare. The signed request
   * has no body. An ineligible or absent enrollment returns `not_found`.
   */
  | { step: "active"; pair_id: Hex32 }
  | { step: "cancelled" };

/** `GET /v1/enrollments/{enrollment_id}/new-device`, by the new device. */
export interface NewDeviceBundle {
  enrollment_id: Hex32;
  sealed_from_source: SealedBox;
  /** Secret (to the new device). */
  from_server: B64;
}

export interface PendingEnrollment {
  enrollment_id: Hex32;
  purpose: KeyPurpose;
  /** Whether `NewDeviceBundle` is ready. */
  bundle_ready: boolean;
  expires_at: number;
  /** Recovery kits only: the generation reserved for this kit (same on every read). */
  kit_generation?: number;
}

/** `GET /v1/devices/self/enrollments`, by a new device: enrollments naming its key. */
export interface PendingEnrollments {
  enrollments: PendingEnrollment[];
}

/**
 * `POST /v1/enrollments/{id}/takeover`: the import's A is active elsewhere. The proof is a
 * rime-core proof of knowledge of A's secret (not a BIP-340 signature), bound to the
 * origin, this account, the enrollment, the import context and `expires_at`.
 */
export interface TakeoverRequest {
  op_id: Hex32;
  proof: B64;
  expires_at: number;
}

export type TransferState = "pending" | "completed" | "cancelled" | "expired";

export interface TransferInfo {
  transfer_id: Hex32;
  user_key: Hex32;
  state: TransferState;
  requested_at: number;
  effective_at: number;
  /** `effective_at` + 24 h; nothing changes if not completed by then. */
  expires_at: number;
}

export interface TakeoverTicket {
  enrollment_id: Hex32;
  transfer: TransferInfo;
}

/** `GET /v1/transfers`; `POST /v1/transfers/{id}/cancel` answers with the `TransferInfo`. */
export interface TransferList {
  outgoing: TransferInfo[];
  incoming: TransferInfo[];
}

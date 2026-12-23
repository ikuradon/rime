// Accounts and devices (see `crates/rime-api/src/account.rs`).

import type { Hex32, Hex33 } from "./encoding.ts";
/** A (`user`, the Nostr identity) or B (`signer`, the NIP-46 transport key). */
export type KeyPurpose = "user" | "signer";

/**
 * `POST /v1/accounts`, signed by the new device's key (the only request an
 * unknown key may sign, and only when `device_key` is that key).
 */
export interface CreateAccountRequest {
  /** Random, kept until answered: same id + same body = the stored answer. */
  op_id: Hex32;
  device_key: Hex32;
  device_name: string;
  /** Required with `REGISTRATION=invite`. */
  invite_code?: string;
}

export interface CreateAccountResponse {
  account_id: Hex32;
}

export type DeviceKind = "browser" | "recovery_kit";

/** A device is a normal device only once both its A and B pairs are active. */
export type DeviceState = "enrolling" | "active" | "revocation_pending" | "revoked";

export type PairState = "pending" | "active" | "revoked";

export interface PairInfo {
  pair_id: Hex32;
  purpose: KeyPurpose;
  state: PairState;
  /** The device's verifying share (for the list of known shares). */
  device_share: Hex33;
}

export interface DeviceInfo {
  device_key: Hex32;
  name: string;
  kind: DeviceKind;
  state: DeviceState;
  created_at: number;
  /** Recovery kits only. */
  kit_generation?: number;
  /** When a delayed revocation takes effect. */
  revocation_at?: number;
  pairs: PairInfo[];
}

/** `GET /v1/devices`. */
export interface DeviceList {
  repair_target_count?: number;
  account_id: Hex32;
  user_key: Hex32;
  signer_key: Hex32;
  /** The only kit generation valid for recovery; absent if there is none. */
  current_kit_generation?: number;
  /** Revoked devices included. A recovery kit whose enrollments all closed before it became active is not. */
  devices: DeviceInfo[];
}

/** Answer to `POST /v1/devices/{device_key}/revoke`. */
export interface RevokeDeviceResponse {
  /** `revoked`, or `revocation_pending` for a recovery kit revoked by a browser. */
  state: DeviceState;
  effective_at: number;
  /** Empty while pending. */
  revoked_pairs: Hex32[];
}

/**
 * `GET /v1/devices/self/revocation`, the one request a revoked key may sign:
 * delete exactly these pairs' shares (compare-and-delete per slot).
 */
export interface RevocationNotice {
  account_id: Hex32;
  device_key: Hex32;
  revoked_pairs: Hex32[];
  revoked_at: number;
}

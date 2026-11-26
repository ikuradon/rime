// Accounts and devices (see `crates/rime-api/src/account.rs`).

import type { Hex32, Hex33 } from "./encoding.ts";
/** A (`user`, the Nostr identity) or B (`signer`, the NIP-46 transport key). */
export type KeyPurpose = "user" | "signer";

/** `POST /v1/accounts`, signed by the new device's key. */
export interface CreateAccountRequest {
  device_key: Hex32;
  device_name: string;
  /** Required with `REGISTRATION=invite`. */
  invite_code?: string;
}

export interface CreateAccountResponse {
  account_id: Hex32;
}

export type DeviceKind = "browser" | "recovery_kit";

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
  created_at: number;
  pairs: PairInfo[];
}

/** `GET /v1/devices`. */
export interface DeviceList {
  account_id: Hex32;
  user_key: Hex32;
  signer_key: Hex32;
  /** Revoked devices included. */
  devices: DeviceInfo[];
}

/** Answer to `POST /v1/devices/{device_key}/revoke`. */
export interface RevokeDeviceResponse {
  revoked_pairs: Hex32[];
}

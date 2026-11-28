// Pairing (see `crates/rime-api/src/pairing.rs`).

import type { B64, Hex32 } from "./encoding.ts";
/** Prefix of the pairing URI: `rime-pair:` + base64url(JSON of `PairingInvite`). */
export const PAIRING_URI_PREFIX = "rime-pair:";

/** The new device's QR code. Never sent to the server. */
export interface PairingInvite {
  v: 1;
  /** Server origin (`https://…`); the scanning device refuses another. */
  server: string;
  device_key: Hex32;
  /** Secret, to the scanning device only. */
  pairing_secret: B64;
}

/** A message sealed from one device to another; the server only relays it. */
export interface SealedBox {
  v: 1;
  sender_key: Hex32;
  ciphertext: B64;
}

export type PairingKind =
  | "commit1"
  | "commit2"
  | "open1"
  | "open2"
  | "confirm1"
  | "confirm2"
  | "cancel";

/** Body of a SAS v1 relay PUT or POST. The attempt ID is in the path. */
export type PairingMessage = {
  [K in PairingKind]: { kind: K; value: K extends "cancel" ? "" : B64 };
}[PairingKind];

export type PairingRole = "d1" | "d2";

export interface PairingEntry {
  role: PairingRole;
  message: PairingMessage;
}

export interface PairingMessages {
  /** Fixed Unix seconds deadline, exclusive. */
  expires_at: number;
  /** Visible messages in the order they were committed. */
  messages: PairingEntry[];
}

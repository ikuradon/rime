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

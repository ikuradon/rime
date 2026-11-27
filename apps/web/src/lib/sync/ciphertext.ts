import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { SyncRecord } from "@rime/api-types";
import { decode } from "../account/protocol.ts";
import { invariant } from "./wire.ts";

// Match rime-core's MAX_RECORD_CIPHERTEXT: wire header, NIP-44 nonce,
// length prefix, padded plaintext and MAC.
const maxCiphertextBytes = 6 + 32 + 2 + 32 * 1024 + 32;
const maxCiphertextChars = Math.ceil((maxCiphertextBytes * 4) / 3);

/** Verify a record's ciphertext even when this device cannot decrypt its epoch. */
export function verifyCiphertext({ header, ciphertext }: SyncRecord): void {
  invariant(
    typeof ciphertext === "string" &&
      ciphertext.length > 0 &&
      ciphertext.length <= maxCiphertextChars,
  );
  invariant(bytesToHex(sha256(decode(ciphertext))) === header.ciphertext_hash);
}

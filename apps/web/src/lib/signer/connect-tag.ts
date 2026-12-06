import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

/** Domain label, so this digest is never the same value as another use of the secret. */
const LABEL = "rime connect secret tag v1\u0000";

/**
 * A device-local tag of a bunker secret (docs/ui-sheets.md 4.5). The service worker stores it on the approval
 * mailbox row of a `connect` job it deferred, and the connect sheet compares it with the tag of the URI it shows.
 * Only this digest is stored or compared; the secret itself never leaves the decrypted request or the sheet.
 */
export function connectSecretTag(secret: string): string {
  return bytesToHex(sha256(utf8ToBytes(LABEL + secret)));
}

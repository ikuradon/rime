/** A recovery into this browser that ended before anything was saved: there is nothing to resume (t549). */
import { RecoveryInProgress } from "../account/recovery-lock.ts";
import { revokedAfterRefusal } from "../account/own-revocation.ts";
import { apiOrigin, loadKitWasm, recoveryError } from "../account/recovery-runtime.ts";
import { ApiFailure } from "../api/index.ts";
import { Connection, currentDevicePublicKey } from "../storage/index.ts";
import { within } from "./storage-stall.ts";

const SAVED_READ_MS = 3000;

export const START_AGAIN =
  "このブラウザには、まだ復旧のデータを保存していません。やり直すには、復旧キットのページで、ファイルをもう一度選び、「復旧を開始」を押してください。";

/**
 * True only when the storage answered and holds no device key. The recovery saves its key before it asks the kit for
 * anything, so without one nothing was started. Another window that is recovering now may be just before that.
 */
export async function nothingStarted(cause: unknown): Promise<boolean> {
  if (cause instanceof RecoveryInProgress) return false;
  const db = new Connection();
  try {
    return (
      (await within<string | null | false>(currentDevicePublicKey(db), SAVED_READ_MS, false)) ===
      null
    );
  } finally {
    db.close();
  }
}

export const REVOKED_HERE =
  "このブラウザの端末は失効しているため、続きから再開できません。復旧するには、復旧キットのページで、有効なキットのファイルを選び、「復旧を開始」を押してください。";

/** True when the server proves that the device saved here was revoked. Throws when a refusal could not be checked. */
export async function deviceRevokedHere(cause: unknown): Promise<boolean> {
  if (!(cause instanceof ApiFailure)) return false;
  const db = new Connection();
  try {
    return await revokedAfterRefusal(cause, await loadKitWasm(), db, { origin: apiOrigin });
  } finally {
    db.close();
  }
}

/** Why it ended, without the claims of `recoveryError` that need saved data. `popup`: the kit page opened this tab. */
export function notStartedError(cause: unknown, popup: boolean): string {
  if (!popup && cause instanceof ApiFailure && cause.code === "conflict")
    return "このブラウザに、途中の復旧はありません。";
  if (cause instanceof DOMException && cause.name === "AbortError")
    return "復旧を始められませんでした。";
  return recoveryError(cause);
}

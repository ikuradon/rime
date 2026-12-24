import { ApiClient, ApiFailure, jobProtocol } from "../api/index.ts";
import { type DbSource, observeCurrentDevice } from "../storage/index.ts";
import { openCurrentDevice } from "./pairing-state.ts";
import { checkOwnRevocation } from "./revocation.ts";
import type { AccountWasm } from "./wasm.ts";

/** The answers that a revoked device gets, and the storage's when its device came in by another way. */
const REFUSALS = new Set(["forbidden", "unauthorized", "conflict"]);

export interface OwnServer {
  origin: string;
  protocol?: 1 | 2;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
}

/**
 * After a refusal: true only when the server proves, to the key saved here, that this browser's device was revoked. The
 * storage then lets a recovery start with a new key (t549). A check that gets no answer throws, except after a conflict,
 * whose own reason stands.
 */
export async function revokedAfterRefusal(
  cause: unknown,
  wasm: AccountWasm,
  db: DbSource,
  { origin, protocol = jobProtocol, fetcher, signal }: OwnServer,
): Promise<boolean> {
  if (!(cause instanceof ApiFailure && REFUSALS.has(cause.code))) return false;
  const ref = await observeCurrentDevice(db, origin);
  if (ref === undefined) return false;
  const key = await openCurrentDevice(wasm, db);
  try {
    if (key.publicKey !== ref.key) return false;
    const api = new ApiClient(origin, protocol, key, fetcher).withRequestTimeout(10_000);
    return await checkOwnRevocation(
      wasm,
      db,
      signal === undefined ? api : api.withSignal(signal),
      ref,
    );
  } catch (error) {
    if (cause.code === "conflict") return false;
    throw error;
  } finally {
    key.free();
  }
}

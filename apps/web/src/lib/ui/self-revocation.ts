import { checkOwnRevocation, openCurrentDevice } from "../account/index.ts";
import { isCurrentDeviceRevoked, observeCurrentDevice } from "../storage/index.ts";
import { apiFor, type Runtime } from "./runtime.ts";

export class SelfRevoked extends Error {}

/** Check the saved key independently of registration ownership. Only this path signs the notice lookup. */
export async function checkSavedDeviceRevocation(
  rt: Runtime,
  expectedKey?: string,
  lifetime?: AbortSignal,
): Promise<boolean> {
  const timeout = AbortSignal.timeout(3000);
  const signal = lifetime === undefined ? timeout : AbortSignal.any([lifetime, timeout]);
  const ref = await observeCurrentDevice(
    rt.db,
    rt.origin,
    expectedKey === undefined ? undefined : { key: expectedKey },
    signal,
  );
  if (ref === undefined) return false;
  if (ref.revokedAccount !== undefined) return isCurrentDeviceRevoked(rt.db, ref);
  if (!ref.reserved && ref.account === undefined) return false;
  const key = await openCurrentDevice(rt.wasm, rt.db);
  try {
    if (key.publicKey !== ref.key) return false;
    return await checkOwnRevocation(rt.wasm, rt.db, apiFor(rt, key).withSignal(signal), ref);
  } finally {
    key.free();
  }
}

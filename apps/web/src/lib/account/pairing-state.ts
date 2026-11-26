import { ApiFailure } from "../api/index.ts";
import { loadCurrentDeviceKey, readShare, type DbSource } from "../storage/index.ts";
import type { ActivePair } from "./initial.ts";
import type { AccountWasm, DeviceKey } from "./wasm.ts";

export async function verifyStoredUser(
  wasm: AccountWasm,
  db: DbSource,
  pair: ActivePair,
): Promise<void> {
  const bytes = await readShare(db, pair.pairId);
  if (!bytes) throw new ApiFailure("storage_failed");
  try {
    const share = wasm.DeviceShare.open(bytes, "user", pair.groupKey);
    try {
      if (share.pairId !== pair.pairId) throw new ApiFailure("storage_failed");
    } finally {
      share.free();
    }
  } finally {
    bytes.fill(0);
  }
}

export async function openCurrentDevice(wasm: AccountWasm, db: DbSource): Promise<DeviceKey> {
  const stored = await loadCurrentDeviceKey(db);
  if (!stored) throw new ApiFailure("storage_failed");
  try {
    const key = wasm.DeviceKey.open(stored.bytes);
    if (key.publicKey === stored.publicKey) return key;
    key.free();
    throw new ApiFailure("storage_failed");
  } finally {
    stored.bytes.fill(0);
  }
}

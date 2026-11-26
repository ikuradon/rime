/** The part of `StorageManager` this needs (so tests can stand in for it). */
export interface PersistentStorage {
  persist?: () => Promise<boolean>;
  persisted?: () => Promise<boolean>;
}

/**
 * Asks the browser not to evict this origin's storage. Call it right after
 * the account is activated (architecture 3). Returns whether storage is now
 * persistent; `false` when the API is missing, throws, or the browser says no.
 * Never rejects: the caller decides how loudly to nudge the user towards a
 * recovery kit when this is `false`.
 */
export async function requestPersistentStorage(
  storage: PersistentStorage | undefined = typeof navigator === "undefined"
    ? undefined
    : navigator.storage,
): Promise<boolean> {
  if (storage === undefined) {
    return false;
  }
  try {
    if (typeof storage.persisted === "function" && (await storage.persisted())) {
      return true;
    }
    if (typeof storage.persist !== "function") {
      return false;
    }
    return await storage.persist();
  } catch {
    return false;
  }
}

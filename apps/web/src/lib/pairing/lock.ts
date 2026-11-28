/**
 * One exclusive Web Lock per origin, held from choosing a mode until the enrollment ends or is
 * cancelled (architecture 4.5.2). `ifAvailable` means a second tab never waits: it learns that
 * another tab is adding a device. Without Web Locks nothing starts.
 */
export type PairingLockFailure = "busy" | "unsupported";

export class PairingLockError extends Error {
  constructor(readonly reason: PairingLockFailure) {
    super(reason === "busy" ? "pairing_busy" : "pairing_lock_unsupported");
    this.name = "PairingLockError";
  }
}

export interface PairingLock {
  release(): void;
}

export function lockName(origin: string): string {
  return `rime:pairing:${origin}`;
}

export async function acquirePairingLock(
  origin: string,
  locks: Pick<LockManager, "request"> | undefined = globalThis.navigator?.locks,
): Promise<PairingLock> {
  if (locks === undefined) throw new PairingLockError("unsupported");
  const held = Promise.withResolvers<PairingLock | undefined>();
  const hold = Promise.withResolvers<void>();
  void locks
    .request(lockName(origin), { mode: "exclusive", ifAvailable: true }, (lock) => {
      if (lock === null) {
        held.resolve(undefined);
        return undefined;
      }
      held.resolve({ release: () => hold.resolve() });
      return hold.promise;
    })
    .catch(() => {
      held.resolve(undefined);
    });
  const lock = await held.promise;
  if (lock === undefined) throw new PairingLockError("busy");
  return lock;
}

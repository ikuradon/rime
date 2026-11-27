export class RecoveryInProgress extends Error {
  constructor() {
    super("recovery_in_progress");
  }
}

/** One WebApp database holds one current recovery device, even before its key exists. */
export function withRecoveryLock<T>(
  locks: Pick<LockManager, "request"> | undefined,
  recover: () => Promise<T>,
): Promise<T> {
  if (!locks) return Promise.reject(new Error("recovery_lock_unavailable"));
  return locks.request("rime:recovery", { mode: "exclusive", ifAvailable: true }, (lock) => {
    if (!lock) throw new RecoveryInProgress();
    return recover();
  });
}

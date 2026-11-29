export { RegistrationBusy as RecoveryInProgress } from "../storage/index.ts";

/** The storage lease is acquired by RecoveryBrowser.open, before it reads or generates a key. */
export function withRecoveryLock<T>(
  locks: Pick<LockManager, "request"> | undefined,
  recover: () => Promise<T>,
): Promise<T> {
  if (!locks) return Promise.reject(new Error("recovery_lock_unavailable"));
  return recover();
}

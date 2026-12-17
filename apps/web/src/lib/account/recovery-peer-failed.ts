/**
 * The other window reported that it stopped. It did not close, and the reason is its own to show.
 * `interrupted`: it could not publish the permission log after the retries (it cannot tell a lost race from a
 * failed device-list check, so the kit page must not claim the new kit is still registered).
 */
export class RecoveryPeerFailed extends Error {
  constructor(readonly interrupted = false) {
    super("recovery_peer_failed");
  }
}

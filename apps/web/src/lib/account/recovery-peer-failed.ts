/** The other window reported that it stopped. It did not close, and the reason is its own to show. */
export class RecoveryPeerFailed extends Error {
  constructor() {
    super("recovery_peer_failed");
  }
}

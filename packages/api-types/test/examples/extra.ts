// Further positive forms (`<Type>.<case>.json`): contract states the maximal form cannot show.
import type * as api from "../../src/index.ts";

import { blob, id, k2, k3, lease, pair, sig, unsigned } from "./common.ts";
import { single } from "./single.ts";

/** Further positive forms of a type, as `<Type>.<case>.json`. */
export const extra = {
  // Already signed by an earlier lease: the event, no commitment.
  "JobClaim.after_sign": {
    job_id: id,
    lease: single.JobClaim.lease,
    deadline: 1_790_000_120,
    request: single.JobClaim.request,
    signer_pair: pair,
    signer_ecdh: blob,
    signer_commitment: blob,
    user_pair: pair,
    progress: { user_signature: { event_id: id, sig }, ecdh_peer: k3 },
    client_generation: 3,
    sync_head: 17,
  } satisfies api.JobClaim,
  // An approved `connect`: `begin`, and never `end` with it.
  "JobCompletion.begin": {
    lease,
    response: { ...unsigned, pubkey: k2, kind: 24_133, tags: [["p", k3]] },
    device_commitment: blob,
    signature_share: blob,
    session: { begin: { client_generation: 3 } },
  } satisfies api.JobCompletion,
};

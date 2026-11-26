// Client sessions (see `crates/rime-api/src/session.rs`). The server learns only the
// client's public key from these, never the requests; it uses them for the relay's
// reserved intake for known clients and grants no authority.

import type { Hex32 } from "./encoding.ts";
import type { SessionEnd } from "./job.ts";

/** `POST /v1/sessions`: approved outside a job (`nostrconnect://`, settings). */
export interface StartSessionRequest {
  op_id: Hex32;
  /** The device's own account; anything else is `forbidden`. */
  account_id: Hex32;
  client_key: Hex32;
}

/** `POST /v1/sessions/end`: logout or block outside a job. */
export interface EndSessionRequest {
  op_id: Hex32;
  account_id: Hex32;
  client_key: Hex32;
  end: SessionEnd;
}

export type ClientState = "known" | "logged_out" | "blocked";

/** Answer to both (also to a repeated request: the current state). */
export interface ClientSession {
  client_key: Hex32;
  signer_key: Hex32;
  state: ClientState;
  updated_at: number;
  updated_by: Hex32;
}

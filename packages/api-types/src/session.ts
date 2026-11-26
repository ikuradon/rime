// Client sessions (see `crates/rime-api/src/session.rs`). The server learns only the
// client's public key from these, never the requests; it uses them for the relay's
// reserved intake for known clients and grants no authority.

import type { Hex32 } from "./encoding.ts";
import type { SessionEnd } from "./job.ts";

/** `POST /v1/sessions`: approve from the settings (also the only way to lift a block). */
export interface StartSessionRequest {
  op_id: Hex32;
  /** The device's own account; anything else is `forbidden`. */
  account_id: Hex32;
  client_key: Hex32;
  /** The row's generation the user saw (0 if none); otherwise `conflict`. */
  expected_generation: number;
}

/** `POST /v1/sessions/end`: logout or block outside a job. */
export interface EndSessionRequest {
  op_id: Hex32;
  account_id: Hex32;
  client_key: Hex32;
  /** A `logout` of a blocked client changes nothing; a `block` applies whatever the generation. */
  end: SessionEnd;
  expected_generation: number;
}

export type ClientState = "known" | "logged_out" | "blocked";

/** Answer to both (also to a repeated request: the current state). */
export interface ClientSession {
  client_key: Hex32;
  signer_key: Hex32;
  state: ClientState;
  /** Grows by one with every change of the row. */
  generation: number;
  updated_at: number;
  updated_by: Hex32;
}

/** `GET /v1/sessions`: every client row of the account. */
export interface ClientSessionList {
  sessions: ClientSession[];
}

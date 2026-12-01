// Server (see `crates/rime-api/src/server.rs`).

import type { B64, Hex32 } from "./encoding.ts";
/** `REGISTRATION=invite|open|closed`. */
export type Registration = "invite" | "open" | "closed";

/** `GET /v1/server` (no authentication). */
export interface ServerInfo {
  api_version: number;
  rules_id?: Hex32;
  server_version: string;
  registration: Registration;
  /** VAPID public key for `PushManager.subscribe`. */
  vapid_public_key: B64;
  /** Built-in relay (`wss://…`). */
  relay_url: string;
  server_time: number;
}

/** Body of `GET /healthz`. */
export type HealthzResponse = "ok";

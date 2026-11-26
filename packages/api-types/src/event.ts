// Nostr events (see `crates/rime-api/src/event.rs`).

import type { Hex32, Hex64 } from "./encoding.ts";
export interface NostrEvent {
  id: Hex32;
  pubkey: Hex32;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: Hex64;
}

export interface UnsignedNostrEvent {
  pubkey: Hex32;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
}

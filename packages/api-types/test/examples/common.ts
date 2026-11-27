// Shared values for the typed examples.
import type * as api from "../../src/index.ts";

export const k1 = "11".repeat(32);
export const k2 = "22".repeat(32);
export const k3 = "33".repeat(32);
export const id = "44".repeat(32);
export const pair = "55".repeat(32);
export const point = `02${"66".repeat(32)}`;
export const sig = "77".repeat(64);
export const blob = "AQID";
export const lease: api.LeaseRef = { lease_id: id, fence: 2 };
export const approval: api.ApprovalWait = {
  waiting_device: k1,
  fence: lease.fence,
  deadline: 1_790_000_300,
};
export const unsigned: api.UnsignedNostrEvent = {
  pubkey: k1,
  created_at: 1_790_000_000,
  kind: 1,
  tags: [["p", k2]],
  content: "hello",
};
export const signed: api.NostrEvent = { id, sig, ...unsigned };
export const request: api.NostrEvent = {
  id,
  pubkey: k3,
  created_at: 1_790_000_000,
  kind: 24_133,
  tags: [["p", k2]],
  content: "encrypted",
  sig,
};
export const sealed: api.SealedBox = { v: 1, sender_key: k1, ciphertext: blob };

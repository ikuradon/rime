// Web Push (see `crates/rime-api/src/push.rs`).

import type { B64, Hex32 } from "./encoding.ts";
export interface PushKeys {
  p256dh: B64;
  auth: B64;
}

/** `PushSubscription.toJSON()` minus `expirationTime`. */
export interface WebPushSubscription {
  endpoint: string;
  keys: PushKeys;
}

/** `PUT /v1/devices/self/push`. */
export interface PutPushSubscription {
  subscription: WebPushSubscription;
}

/** Web Push payload. Wakes the device; carries no secrets. */
export type PushMessage =
  | { type: "job"; job_id: Hex32; account_id: Hex32; deadline: number }
  | { type: "enrollment"; enrollment_id: Hex32 }
  /** Every active device fetches `GET /v1/devices` again. */
  | { type: "devices_changed"; account_id: Hex32 }
  /** The permission log grew: fetch records after the local head. */
  | { type: "sync"; account_id: Hex32; head: number }
  /** Not a delete order: the named device asks `GET /v1/devices/self/revocation`. */
  | { type: "revoked"; account_id: Hex32; device_key: Hex32 };

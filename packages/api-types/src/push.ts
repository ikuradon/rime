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

export const PUSH_PROBE_VARIANTS = [
  "v0",
  "v1",
  "v2",
  "v3",
  "v4",
  "v5_1",
  "v5_3",
  "v5_5",
  "v6",
  "v7",
  "v8",
] as const;
export type PushProbeVariant = (typeof PUSH_PROBE_VARIANTS)[number];

/** Development-only `PUT /v1/devices/self/push/probe`. */
export interface PutPushProbe {
  delay_minutes: 0 | 1 | 5 | 15;
  variant: PushProbeVariant;
}

export interface PushProbeReservation {
  reservation_id: string;
  variant: PushProbeVariant;
  reserved_at: number;
  send_at: number;
  expires_at: number;
}

/** Development-only `GET /v1/devices/self/push/probe`. */
export interface PushProbeStatus {
  reservation?: PushProbeReservation;
}

/** Web Push payload. Wakes the device; carries no secrets. */
export type PushMessage =
  | { type: "notification_probe"; variant: PushProbeVariant; reservation_id: string }
  /** `lane`: requests with the same value wait in one line. Only for the order; proves nothing about the app. */
  | { type: "job"; job_id: Hex32; account_id: Hex32; deadline: number; lane?: Hex32 }
  | { type: "enrollment"; enrollment_id: Hex32 }
  /** Every active device fetches `GET /v1/devices` again. */
  | { type: "devices_changed"; account_id: Hex32; repair_target_count?: number }
  /** The permission log grew: fetch records after the local head. */
  | { type: "sync"; account_id: Hex32; head: number }
  /** Not a delete order: the named device asks `GET /v1/devices/self/revocation`. */
  | { type: "revoked"; account_id: Hex32; device_key: Hex32 };

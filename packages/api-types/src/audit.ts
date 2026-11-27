import type { Hex32 } from "./encoding.ts";

/** Account-bound position. Replay it verbatim, or use literal `0` to start. */
export type SecurityCursor = string;

/** `GET /v1/security-changes/after/{cursor}`, in ascending sequence order. */
export interface SecurityChanges {
  entries: SecurityChange[];
  end_cursor: SecurityCursor;
  /** Sequence at end_cursor, or zero before the first change. */
  end_seq: number;
  /** First retained fact reachable in this feed, if any. */
  oldest_available_seq?: number;
}

export type SecurityChange =
  | {
      kind: "fact";
      seq: number;
      source_id: Hex32;
      event_kind: SecurityEventKind;
      occurred_at: number;
      /** Acting device's public key, or null for a system action. */
      actor: Hex32 | null;
      /** Affected device or A public key, as determined by event_kind. */
      target: Hex32;
    }
  | {
      kind: "gap";
      /** The endpoints are inclusive sequence numbers. */
      from_seq: number;
      through_seq: number;
      reason: SecurityGapReason;
    };

export type SecurityEventKind =
  | "device_added"
  | "device_revoked"
  | "key_imported"
  | "transfer_in"
  | "transfer_out";

export type SecurityGapReason = "retention" | "unresolved_restore";

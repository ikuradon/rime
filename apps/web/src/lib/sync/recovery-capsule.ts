import type { SyncHead } from "@rime/api-types";
import { ApiFailure, isRecord } from "../api/error.ts";
import { hex, u64 } from "./wire.ts";

export class StaleRecoveryHead extends ApiFailure {
  constructor() {
    super("conflict");
    this.name = "StaleRecoveryHead";
  }
}

interface PendingPiece {
  seq: number;
  id: string;
  content: Uint8Array;
}

export interface RecoveryCapsule {
  kitKey: string;
  head: SyncHead;
  state: Uint8Array;
  pending: PendingPiece[];
  grant: Uint8Array;
  /**
   * キットが R-c で越えた最新の公開済みの復旧の H+1（位置と hash）。4.7 の offer に封入したアンカーはこの H+1 なので、
   * 受け手は自分のアンカーの位置と一致することを確かめてから、最新の復旧の ID として行に残す（設定の写しの束縛。
   * docs/i6-log-repair.md の「権限と一回性」）。キットが復旧を越えていなければ無い。
   */
  repair?: SyncHead;
}

function bytes(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array && value.length > 0;
}

function pendingPiece(value: unknown): value is PendingPiece {
  return isRecord(value) && u64(value["seq"]) && hex(value["id"]) && bytes(value["content"]);
}

export function isRecoveryCapsule(value: unknown): value is RecoveryCapsule {
  return (
    isRecord(value) &&
    hex(value["kitKey"]) &&
    isRecord(value["head"]) &&
    u64(value["head"]["seq"]) &&
    hex(value["head"]["hash"]) &&
    bytes(value["state"]) &&
    bytes(value["grant"]) &&
    (value["repair"] === undefined ||
      (isRecord(value["repair"]) && u64(value["repair"]["seq"]) && hex(value["repair"]["hash"]))) &&
    Array.isArray(value["pending"]) &&
    value["pending"].every(pendingPiece)
  );
}

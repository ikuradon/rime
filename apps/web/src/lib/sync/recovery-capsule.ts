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
    Array.isArray(value["pending"]) &&
    value["pending"].every(pendingPiece)
  );
}

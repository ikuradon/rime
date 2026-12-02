// K から N へ渡す復旧の引継ぎ。状態とランダム値はこの窓の間だけ（RecoveryChannel、同じ利用者の二つの窓）で運ぶ。
// N は自分で公開鎖を読み、同じ範囲を検証してから grant と照合する（docs/i6-log-repair.md の手順 5）。
import type { LogRepairRound, RepairEnrollment } from "@rime/api-types";
import { isRecord } from "../api/error.ts";
import { hex, u64 } from "./wire.ts";

export interface RepairCapsule {
  kitKey: string;
  round: LogRepairRound;
  registrations: RepairEnrollment[];
  memberVersion: number;
  browsers: string[];
  kits: string[];
  state: Uint8Array;
  salt: Uint8Array;
  grant: Uint8Array;
}

function bytes(value: unknown, length?: number): value is Uint8Array {
  return (
    value instanceof Uint8Array &&
    value.length > 0 &&
    (length === undefined || value.length === length)
  );
}

function keys(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((key) => hex(key)) && new Set(value).size === value.length
  );
}

function head(value: unknown): boolean {
  return isRecord(value) && u64(value["seq"]) && hex(value["hash"]);
}

function round(value: unknown): value is LogRepairRound {
  if (!isRecord(value) || !isRecord(value["range"])) return false;
  const range = value["range"];
  return (
    hex(value["store"]) &&
    hex(value["account_id"]) &&
    hex(value["repair_id"]) &&
    u64(value["generation"]) &&
    u64(value["expires_at"]) &&
    u64(value["registration_version"]) &&
    hex(range["rules_id"]) &&
    head(range["previous"]) &&
    head(range["failed"]) &&
    head(range["head"])
  );
}

function registration(value: unknown): value is RepairEnrollment {
  return (
    isRecord(value) &&
    hex(value["account_id"]) &&
    hex(value["enrollment_id"]) &&
    (value["purpose"] === "user" || value["purpose"] === "signer") &&
    hex(value["initiator"]) &&
    hex(value["recipient"]) &&
    head(value["head"]) &&
    u64(value["member_version"])
  );
}

export function isRepairCapsule(value: unknown): value is RepairCapsule {
  return (
    isRecord(value) &&
    hex(value["kitKey"]) &&
    round(value["round"]) &&
    Array.isArray(value["registrations"]) &&
    value["registrations"].length <= 4096 &&
    value["registrations"].every(registration) &&
    u64(value["memberVersion"]) &&
    keys(value["browsers"]) &&
    keys(value["kits"]) &&
    bytes(value["state"]) &&
    bytes(value["salt"], 32) &&
    bytes(value["grant"])
  );
}

export function wipeRepairCapsule(capsule: RepairCapsule): void {
  capsule.state.fill(0);
  capsule.salt.fill(0);
}

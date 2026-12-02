// F9 の耐久化する証拠。新しい保存の口は作らず、既存の公開の recovery-state の行（同じ書き手の手続き、
// meta の店）に F9 専用の名前で置く。storage/index.ts を変えないので、sync-rules の照合の閉包は広げない。
//
// - N: 公開の要求の前の回の証拠（docs/i6-log-repair.md の R-c 節「R-b の責務」と試験 14）。回・registrations・
//   K の鍵・候補の識別子だけ。状態と salt は持たない（H+1 の本文から開く）。H+1 を保存した後に消す。
// - K: 同意の後、送る前の失効の要求（`revoke` の本文）。同じ回では同じ本文だけを送り直す。回が変われば使わない。
import type { LogRepairRound, RepairEnrollment } from "@rime/api-types";
import { isRecord } from "../api/error.ts";
import {
  getRecoveryState,
  removeRecoveryState,
  saveRecoveryState,
  type DbSource,
} from "../storage/index.ts";

export interface RepairEvidence {
  round: LogRepairRound;
  registrations: RepairEnrollment[];
  kitKey: string;
  /** 公開した候補の識別子（`PublishEpoch.candidate`）。 */
  candidate: string;
}

export interface StoredRevoke {
  repairId: string;
  generation: number;
  body: unknown;
}

const HEX32 = /^[0-9a-f]{64}$/u;

/** 既存の行の種類の中で、F9 だけが使う受け手の名前（鍵の 16 進とは重ならない）。 */
const slot = (origin: string, source: string, recipient: "f9-evidence" | "f9-revoke") =>
  ({ kind: "kit-recovery", origin, source, recipient }) as const;

function isEvidence(value: unknown): value is RepairEvidence {
  return (
    isRecord(value) &&
    isRecord(value["round"]) &&
    Array.isArray(value["registrations"]) &&
    typeof value["kitKey"] === "string" &&
    HEX32.test(value["kitKey"]) &&
    typeof value["candidate"] === "string" &&
    HEX32.test(value["candidate"])
  );
}

function isStoredRevoke(value: unknown): value is StoredRevoke {
  return (
    isRecord(value) &&
    typeof value["repairId"] === "string" &&
    typeof value["generation"] === "number" &&
    isRecord(value["body"])
  );
}

export function saveRepairEvidence(
  db: DbSource,
  origin: string,
  deviceKey: string,
  evidence: RepairEvidence,
): Promise<void> {
  return saveRecoveryState(db, slot(origin, deviceKey, "f9-evidence"), structuredClone(evidence));
}

export async function loadRepairEvidence(
  db: DbSource,
  origin: string,
  deviceKey: string,
): Promise<RepairEvidence | undefined> {
  const value = await getRecoveryState<unknown>(db, slot(origin, deviceKey, "f9-evidence"));
  return isEvidence(value) ? value : undefined;
}

export function removeRepairEvidence(
  db: DbSource,
  origin: string,
  deviceKey: string,
): Promise<void> {
  return removeRecoveryState(db, slot(origin, deviceKey, "f9-evidence"));
}

export function saveRepairRevoke(
  db: DbSource,
  origin: string,
  kitKey: string,
  value: StoredRevoke,
): Promise<void> {
  return saveRecoveryState(db, slot(origin, kitKey, "f9-revoke"), structuredClone(value));
}

export async function loadRepairRevoke(
  db: DbSource,
  origin: string,
  kitKey: string,
): Promise<StoredRevoke | undefined> {
  const value = await getRecoveryState<unknown>(db, slot(origin, kitKey, "f9-revoke"));
  return isStoredRevoke(value) ? value : undefined;
}

export function removeRepairRevoke(db: DbSource, origin: string, kitKey: string): Promise<void> {
  return removeRecoveryState(db, slot(origin, kitKey, "f9-revoke"));
}

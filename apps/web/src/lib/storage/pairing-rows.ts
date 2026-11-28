/**
 * What the pairing rows in the `meta` store look like (architecture 4.5.2), and how their keys are
 * made. Pure data: nothing here reads or writes IndexedDB. The gateway checks the lease and trial
 * rows inside its transactions; `pairing-trials.ts` plans and writes the rest through the gateway.
 *
 * - `pairing-lease:{origin}`: who owns the profile's pairing right now (one per origin, shared by
 *   both roles, since they share one Web Lock).
 * - `pairing-trial:{origin}:{role}`: the latest trial's generation and mode. Never deleted, so a
 *   generation is never reused.
 * - `sas-budget:{origin}:{role}`: the start times of the last 24 hours and a clock high-water mark.
 * - `sas-sids:{origin}`: every sid this profile has used for a SAS start (D1 and D2 together).
 * - `pairing-start:{origin}:{k2}:{generation}:{purpose}`: D1's start records (4.5.3).
 */

export type PairingRole = "d1" | "d2";
export type TrialMode = "qr" | "sas";

/** Three SAS starts per role in any 24 hours. */
export const SAS_START_LIMIT = 3;
export const SAS_START_WINDOW_MS = 24 * 60 * 60 * 1000;
/** A fail-closed bound on the used-sid list (about three years at the maximum rate). */
export const SID_HISTORY_LIMIT = 4096;

export type PairingStartCode =
  | "budget_exhausted"
  | "clock_rewound"
  | "sid_reused"
  | "history_full"
  | "storage_failed";

export class PairingStartError extends Error {
  constructor(
    readonly code: PairingStartCode,
    /** For `budget_exhausted`: when the oldest slot comes back (ms). */
    readonly retryAt?: number,
  ) {
    super(code);
    this.name = "PairingStartError";
  }
}

export interface TrialRecord {
  generation: number;
  role: PairingRole;
  mode: TrialMode;
  deviceKey: string;
  startedAt: number;
  sid: string | null;
  open: boolean;
  closedReason: string | null;
}

export interface Budget {
  starts: number[];
  highWater: number;
}

/** The owner of the profile's pairing right. `held` is false once the owner let go. */
export interface LeaseRow {
  token: string;
  epoch: number;
  held: boolean;
}

const HEX_64 = /^[0-9a-f]{64}$/u;
const SID = /^[0-9a-f]{32}$/u;

export function isSid(value: string): boolean {
  return SID.test(value) && value !== "0".repeat(32);
}

export function leaseKey(origin: string): string {
  return `pairing-lease:${origin}`;
}
export function trialKey(origin: string, role: PairingRole): string {
  return `pairing-trial:${origin}:${role}`;
}
export function budgetKey(origin: string, role: PairingRole): string {
  return `sas-budget:${origin}:${role}`;
}
export function sidsKey(origin: string): string {
  return `sas-sids:${origin}`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isLease(value: unknown): value is LeaseRow {
  return (
    isObject(value) &&
    typeof value["token"] === "string" &&
    value["token"].length > 0 &&
    Number.isSafeInteger(value["epoch"]) &&
    typeof value["held"] === "boolean"
  );
}

export function isTrial(value: unknown): value is TrialRecord {
  return (
    isObject(value) &&
    Number.isSafeInteger(value["generation"]) &&
    (value["role"] === "d1" || value["role"] === "d2") &&
    (value["mode"] === "qr" || value["mode"] === "sas") &&
    typeof value["deviceKey"] === "string" &&
    HEX_64.test(value["deviceKey"]) &&
    typeof value["startedAt"] === "number" &&
    (value["sid"] === null || (typeof value["sid"] === "string" && SID.test(value["sid"]))) &&
    typeof value["open"] === "boolean" &&
    (value["closedReason"] === null || typeof value["closedReason"] === "string")
  );
}

export function isBudget(value: unknown): value is Budget {
  return (
    isObject(value) &&
    Array.isArray(value["starts"]) &&
    value["starts"].every((start) => typeof start === "number" && Number.isFinite(start)) &&
    typeof value["highWater"] === "number" &&
    Number.isFinite(value["highWater"])
  );
}

export function isSids(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((sid) => typeof sid === "string" && SID.test(sid));
}

export interface BeginInput {
  origin: string;
  role: PairingRole;
  mode: TrialMode;
  deviceKey: string;
  now: number;
  /** Required for SAS, absent for QR. */
  sid?: string;
}

export function planSas(
  input: BeginInput,
  budget: Budget | undefined,
  sids: string[] | undefined,
): { budget: Budget; sids: string[] } {
  const { sid, now } = input;
  if (sid === undefined || !isSid(sid)) throw new PairingStartError("storage_failed");
  const previous = budget ?? { starts: [], highWater: 0 };
  const newest = Math.max(previous.highWater, ...previous.starts);
  // A clock that went backwards past anything already recorded stops SAS starts.
  if (!Number.isFinite(now) || now < newest) throw new PairingStartError("clock_rewound");
  const live = previous.starts.filter((start) => now - start < SAS_START_WINDOW_MS);
  if (live.length >= SAS_START_LIMIT) {
    throw new PairingStartError("budget_exhausted", Math.min(...live) + SAS_START_WINDOW_MS);
  }
  const used = sids ?? [];
  if (used.includes(sid)) throw new PairingStartError("sid_reused");
  if (used.length >= SID_HISTORY_LIMIT) throw new PairingStartError("history_full");
  return { budget: { starts: [...live, now], highWater: now }, sids: [...used, sid] };
}

/**
 * What D1 must keep, outside any handle, to clean up an enrollment whose start request may or may
 * not have reached the server. Contains no secret.
 */
export interface StartRecord {
  origin: string;
  k1: string;
  k2: string;
  accountId: string;
  generation: number;
  purpose: "user" | "signer";
  /** The op id of the start POST. */
  startOp: string;
  /** The largest HTTP signature `ts` (seconds) that may have been sent for this start. */
  lastTs: number;
  enrollmentId: string | null;
  expiresAt: number | null;
  /** From the accepted contribution. */
  pairId: string | null;
  /** True once the enrollment is known closed (cancelled, expired) or has completed. */
  resolved: boolean;
}

export function startKey(origin: string, k2: string, generation: number, purpose: string): string {
  return `pairing-start:${origin}:${k2}:${String(generation).padStart(12, "0")}:${purpose}`;
}

export function isStart(value: unknown): value is StartRecord {
  return (
    isObject(value) &&
    typeof value["origin"] === "string" &&
    typeof value["k1"] === "string" &&
    typeof value["k2"] === "string" &&
    typeof value["accountId"] === "string" &&
    Number.isSafeInteger(value["generation"]) &&
    (value["purpose"] === "user" || value["purpose"] === "signer") &&
    typeof value["startOp"] === "string" &&
    typeof value["lastTs"] === "number" &&
    (value["enrollmentId"] === null || typeof value["enrollmentId"] === "string") &&
    (value["expiresAt"] === null || typeof value["expiresAt"] === "number") &&
    (value["pairId"] === null || typeof value["pairId"] === "string") &&
    typeof value["resolved"] === "boolean"
  );
}

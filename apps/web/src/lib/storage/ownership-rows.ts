import { onSuccess } from "./db.ts";
import { META_KEYS } from "./schema.ts";
import type { Current, RegistrationKind } from "./writer-source.ts";

export const OWNER = "registration-owner";
export const CURRENT_REVISION = "current-device-revision";

export interface Owner {
  v: 5;
  id: string;
  generation: number;
  held: boolean;
  kind: RegistrationKind;
  origin: string;
  cleanup?: true;
}

const kinds: ReadonlySet<string> = new Set([
  "account",
  "join",
  "offer",
  "recover",
  "kit-receive",
  "kit-offer",
]);

function revision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function validKey(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
}

export function parseOwner(value: unknown): Owner | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "object" ||
    value === null ||
    !("v" in value) ||
    value.v !== 5 ||
    !("id" in value) ||
    typeof value.id !== "string" ||
    !("kind" in value) ||
    typeof value.kind !== "string" ||
    !kinds.has(value.kind) ||
    !("origin" in value) ||
    typeof value.origin !== "string" ||
    !("generation" in value) ||
    !revision(value.generation) ||
    !("held" in value) ||
    typeof value.held !== "boolean" ||
    ("cleanup" in value && value.cleanup !== true)
  )
    throw new TypeError("invalid registration ownership");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated the complete row above
  return value as Owner;
}

export function readCurrent(meta: IDBObjectStore, visit: (current: Current) => void): void {
  onSuccess<unknown>(meta.get(META_KEYS.currentDeviceKey), (key) => {
    if (key !== undefined && !validKey(key)) throw new TypeError("invalid current device key");
    onSuccess<unknown>(meta.get(CURRENT_REVISION), (value) => {
      if (value === undefined) {
        visit({ key: key ?? null, revision: 0 });
      } else {
        if (
          typeof value !== "object" ||
          value === null ||
          !("v" in value) ||
          value.v !== 5 ||
          !("revision" in value) ||
          !revision(value.revision)
        )
          throw new TypeError("invalid current device revision");
        visit({ key: key ?? null, revision: value.revision });
      }
    });
  });
}

export function incrementRevision(previous: number): number {
  const next = previous + 1;
  if (!Number.isSafeInteger(next)) throw new TypeError("revision exhausted");
  return next;
}

export function advanceCurrent(meta: IDBObjectStore, current: Current): void {
  meta.put({ v: 5, revision: incrementRevision(current.revision) }, CURRENT_REVISION);
}

export const RESERVATION = "registration-reservation";

export interface Reservation {
  v: 5;
  key: string;
  kind: RegistrationKind;
  origin: string;
  accountOp?: string;
}

export function parseReservation(value: unknown): Reservation | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "object" ||
    value === null ||
    !("v" in value) ||
    value.v !== 5 ||
    !("key" in value) ||
    !validKey(value.key) ||
    !("kind" in value) ||
    typeof value.kind !== "string" ||
    !kinds.has(value.kind) ||
    !("origin" in value) ||
    typeof value.origin !== "string" ||
    ("accountOp" in value && (value.kind !== "account" || !validKey(value.accountOp)))
  )
    throw new TypeError("invalid registration reservation");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated the complete row above
  return value as Reservation;
}

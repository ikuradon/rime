import type {
  DeviceAccountRecord,
  DeviceKeyRecord,
  EnrollmentRecord,
  OpRecord,
  QuarantineRecord,
  ShareRecord,
} from "./schema.ts";

/** A stored value that is not the shape this module wrote. */
export class CorruptRecordError extends Error {
  constructor(what: string) {
    super(`stored ${what} is malformed`);
    this.name = "CorruptRecordError";
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNullableBytes(value: unknown): value is Uint8Array | null {
  return value === null || value instanceof Uint8Array;
}

export function isShareRecord(value: unknown): value is ShareRecord {
  return (
    isObject(value) && typeof value["pairId"] === "string" && value["bytes"] instanceof Uint8Array
  );
}

export function isDeviceKeyRecord(value: unknown): value is DeviceKeyRecord {
  return (
    isObject(value) &&
    typeof value["publicKey"] === "string" &&
    value["bytes"] instanceof Uint8Array
  );
}

export function isDeviceAccountRecord(value: unknown): value is DeviceAccountRecord {
  return (
    isObject(value) &&
    typeof value["publicKey"] === "string" &&
    typeof value["accountId"] === "string"
  );
}

export function isEnrollmentRecord(value: unknown): value is EnrollmentRecord {
  return (
    isObject(value) &&
    value["v"] === 5 &&
    typeof value["enrollmentId"] === "string" &&
    value["forServer"] instanceof Uint8Array &&
    value["envelope"] instanceof Uint8Array &&
    typeof value["createdAt"] === "number"
  );
}

export function isOpRecord(value: unknown): value is OpRecord {
  if (!isObject(value)) return false;
  const probe = value["qrProbe"];
  return (
    typeof value["opId"] === "string" &&
    typeof value["kind"] === "string" &&
    isNullableBytes(value["detail"]) &&
    (probe === undefined ||
      (isObject(probe) &&
        typeof probe["owner"] === "string" &&
        typeof probe["generation"] === "number" &&
        Number.isSafeInteger(probe["generation"]) &&
        probe["generation"] >= 0))
  );
}

export function isQuarantineRecord(value: unknown): value is QuarantineRecord {
  return (
    isObject(value) && typeof value["pairId"] === "string" && value["bytes"] instanceof Uint8Array
  );
}

/** `undefined` for a missing row; throws `CorruptRecordError` for a row of the wrong shape. */
export function row<T>(
  value: unknown,
  guard: (value: unknown) => value is T,
  what: string,
): T | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!guard(value)) {
    throw new CorruptRecordError(what);
  }
  return value;
}

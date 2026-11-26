import type {
  DeviceInfo,
  DeviceList,
  EnrollmentReply,
  EnrollmentTicket,
  NewDeviceBundle,
  PairInfo,
  PendingEnrollment,
  PendingEnrollments,
  RevocationNotice,
  RevokeDeviceResponse,
  TakeoverTicket,
  TransferInfo,
  TransferList,
} from "@rime/api-types";
import { ApiFailure, isRecord } from "../api/error.ts";

const hex = (value: unknown, pattern: RegExp): value is string =>
  typeof value === "string" && pattern.test(value);
const id = (value: unknown): value is string => hex(value, /^[0-9a-f]{64}$/u);
const point = (value: unknown): value is string => hex(value, /^(?:02|03)[0-9a-f]{64}$/u);
const b64 = (value: unknown): value is string =>
  hex(value, /^[a-zA-Z0-9_-]+$/u) && value.length % 4 !== 1;
const uint = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const generation = (value: unknown) => value === undefined || (uint(value) && value > 0);
const purpose = (value: unknown) => value === "user" || value === "signer";
const deviceState = (value: unknown) =>
  value === "enrolling" ||
  value === "active" ||
  value === "revocation_pending" ||
  value === "revoked";
const array = (value: unknown, valid: (item: unknown) => boolean): boolean =>
  Array.isArray(value) && value.every((item: unknown) => valid(item));

export function checked<T>(value: unknown, valid: (value: unknown) => value is T): T {
  if (!valid(value)) throw new ApiFailure("invalid_response");
  return value;
}

export function isTicket(value: unknown): value is EnrollmentTicket {
  if (
    !isRecord(value) ||
    !id(value["enrollment_id"]) ||
    !id(value["account_id"]) ||
    !purpose(value["purpose"]) ||
    !uint(value["expires_at"])
  )
    return false;
  const start = value["start"];
  return (
    isRecord(start) &&
    (start["kind"] === "dkg" ||
      start["kind"] === "import" ||
      (start["kind"] === "reshare" &&
        id(start["group_key"]) &&
        b64(start["server_commitment"]) &&
        array(start["known_device_shares"], point)))
  );
}

export function isReply(value: unknown): value is EnrollmentReply {
  if (!isRecord(value)) return false;
  switch (value["step"]) {
    case "dkg_round1":
    case "dkg_round2":
      return b64(value["server_package"]);
    case "accepted":
    case "active":
      return id(value["pair_id"]);
    case "storage_challenge":
      return id(value["challenge_id"]) && b64(value["challenge"]);
    case "cancelled":
      return true;
    default:
      return false;
  }
}

function hasStep<S extends EnrollmentReply["step"]>(
  value: unknown,
  step: S,
): value is Extract<EnrollmentReply, { step: S }> {
  return isReply(value) && value.step === step;
}

export function expectStep<S extends EnrollmentReply["step"]>(
  value: unknown,
  step: S,
): Extract<EnrollmentReply, { step: S }> {
  if (!hasStep(value, step)) throw new ApiFailure("invalid_response");
  return value;
}

function isPending(value: unknown): value is PendingEnrollment {
  return (
    isRecord(value) &&
    id(value["enrollment_id"]) &&
    purpose(value["purpose"]) &&
    typeof value["bundle_ready"] === "boolean" &&
    uint(value["expires_at"]) &&
    generation(value["kit_generation"])
  );
}

export function isPendingList(value: unknown): value is PendingEnrollments {
  return isRecord(value) && array(value["enrollments"], isPending);
}

export function isBundle(value: unknown): value is NewDeviceBundle {
  if (!isRecord(value) || !id(value["enrollment_id"]) || !b64(value["from_server"])) return false;
  const box = value["sealed_from_source"];
  return isRecord(box) && box["v"] === 1 && id(box["sender_key"]) && b64(box["ciphertext"]);
}

function isPair(value: unknown): value is PairInfo {
  if (
    !isRecord(value) ||
    !id(value["pair_id"]) ||
    !purpose(value["purpose"]) ||
    !point(value["device_share"])
  )
    return false;
  return (
    value["state"] === "pending" || value["state"] === "active" || value["state"] === "revoked"
  );
}

function isDevice(value: unknown): value is DeviceInfo {
  return (
    isRecord(value) &&
    id(value["device_key"]) &&
    typeof value["name"] === "string" &&
    (value["kind"] === "browser" || value["kind"] === "recovery_kit") &&
    deviceState(value["state"]) &&
    uint(value["created_at"]) &&
    generation(value["kit_generation"]) &&
    (value["revocation_at"] === undefined || uint(value["revocation_at"])) &&
    array(value["pairs"], isPair)
  );
}

export function isDeviceList(value: unknown): value is DeviceList {
  return (
    isRecord(value) &&
    id(value["account_id"]) &&
    id(value["user_key"]) &&
    id(value["signer_key"]) &&
    generation(value["current_kit_generation"]) &&
    array(value["devices"], isDevice)
  );
}

export function isRevoke(value: unknown): value is RevokeDeviceResponse {
  return (
    isRecord(value) &&
    deviceState(value["state"]) &&
    uint(value["effective_at"]) &&
    array(value["revoked_pairs"], id)
  );
}

export function isNotice(value: unknown): value is RevocationNotice {
  return (
    isRecord(value) &&
    id(value["account_id"]) &&
    id(value["device_key"]) &&
    uint(value["revoked_at"]) &&
    array(value["revoked_pairs"], id)
  );
}

export function isTransfer(value: unknown): value is TransferInfo {
  if (
    !isRecord(value) ||
    !id(value["transfer_id"]) ||
    !id(value["user_key"]) ||
    !uint(value["requested_at"]) ||
    !uint(value["effective_at"]) ||
    !uint(value["expires_at"])
  )
    return false;
  const state = value["state"];
  return (
    state === "pending" || state === "completed" || state === "cancelled" || state === "expired"
  );
}

export function isTransfers(value: unknown): value is TransferList {
  return (
    isRecord(value) && array(value["outgoing"], isTransfer) && array(value["incoming"], isTransfer)
  );
}

export function isTakeover(value: unknown): value is TakeoverTicket {
  return isRecord(value) && id(value["enrollment_id"]) && isTransfer(value["transfer"]);
}

// oxlint-disable eslint/max-classes-per-file -- Fixed permission-log failures shared by readers and callers.
import { ApiFailure } from "../api/error.ts";
import type { InvalidRequest, PermissionLogDiagnostic, SyncUnavailable } from "./types.ts";
import { updateRequired } from "./wire.ts";

export const noKeys = new Error("no epoch keys");
export const revoked = new Error("permission log forgotten");

/**
 * 公開済みの復旧の H+1 に、範囲（X〜H）を自分の鍵で読めた端末が通常の経路で出会った（オーナーの決定 item 62）。
 * この端末は X を正当と判断したので、自動では再開せず、ほかの使える端末か有効なキットから登録し直す。
 */
export class RepairReregister extends Error {
  constructor() {
    super("published log repair needs re-registration");
    this.name = "RepairReregister";
  }
}

export class PermissionLogStopped extends ApiFailure {
  constructor(readonly reason: PermissionLogDiagnostic["reason"]) {
    super(reason === "protocol_mismatch" ? reason : "unavailable");
  }
}

/** The app holds more permissions than one record can carry. Nothing was written. */
export class PermissionsTooLarge extends Error {
  constructor() {
    super("permissions too large");
    this.name = "PermissionsTooLarge";
  }
}

export class RequestError extends Error {
  constructor(readonly reason: InvalidRequest["reason"]) {
    super(reason);
  }
}

export function requireRequest(
  condition: boolean,
  reason: InvalidRequest["reason"],
): asserts condition {
  if (!condition) throw new RequestError(reason);
}

export function failure(error: unknown): SyncUnavailable | InvalidRequest {
  if (error instanceof RequestError) return { result: "invalid_request", reason: error.reason };
  if (error === updateRequired) return { result: "unavailable", reason: "update_required" };
  if (error === noKeys) return { result: "unavailable", reason: "no_epoch_keys" };
  if (error === revoked) return { result: "unavailable", reason: "revoked" };
  if (error instanceof RepairReregister) return { result: "unavailable", reason: "reregister" };
  if (error instanceof PermissionLogStopped)
    return {
      result: "unavailable",
      reason: error.reason === "protocol_mismatch" ? "update_required" : error.reason,
    };
  if (error instanceof ApiFailure && error.code === "protocol_mismatch")
    return { result: "unavailable", reason: "update_required" };
  if (
    error instanceof DOMException ||
    (error instanceof ApiFailure && error.code === "storage_failed")
  )
    return { result: "unavailable", reason: "storage" };
  if (
    error instanceof ApiFailure &&
    error.code !== "invalid_response" &&
    error.code !== "invalid_request"
  )
    return { result: "unavailable", reason: "transport" };
  return { result: "unavailable", reason: "verification" };
}

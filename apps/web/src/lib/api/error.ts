// oxlint-disable eslint/max-classes-per-file -- the confirmed mismatch shares the API error contract
import type { ErrorCode } from "@rime/api-types";

const codes = {
  bad_request: true,
  unauthorized: true,
  forbidden: true,
  not_found: true,
  conflict: true,
  registration_closed: true,
  invite_invalid: true,
  enrollment_closed: true,
  key_in_use: true,
  check_failed: true,
  lease_lost: true,
  job_closed: true,
  rate_limited: true,
  unavailable: true,
  internal: true,
} satisfies Record<ErrorCode, true>;

export type ClientErrorCode =
  | ErrorCode
  | "network"
  | "protocol_mismatch"
  | "invalid_response"
  | "invalid_request"
  | "body_too_large"
  | "signing_failed"
  | "storage_failed";

export class ApiFailure extends Error {
  constructor(
    readonly code: ClientErrorCode,
    readonly status?: number,
    readonly retry_after_ms?: number,
  ) {
    super(code);
    this.name = "ApiFailure";
  }
}

export const protocolMismatchMessage =
  "アプリとサーバの版が合いません。アプリを更新して、もう一度お試しください。";

/** A rejected write and a fresh server announcement confirmed different sync rules. */
export class SyncRulesMismatch extends ApiFailure {
  constructor() {
    super("protocol_mismatch");
    this.name = "SyncRulesMismatch";
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && Object.hasOwn(codes, value);
}

export function responseFailure(status: number, value: unknown): ApiFailure {
  const body = isRecord(value) ? value["error"] : undefined;
  if (!isRecord(body) || !isErrorCode(body["code"]))
    return new ApiFailure("invalid_response", status);
  const delay = body["retry_after_ms"];
  return new ApiFailure(
    body["code"],
    status,
    typeof delay === "number" && Number.isSafeInteger(delay) && delay >= 0 ? delay : undefined,
  );
}

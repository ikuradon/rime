import { isSyncRulesFrom } from "@rime/api-types";
import { isRecord } from "../api/error.ts";
import type { LogRecord, PermissionsV2 } from "./types.ts";
import { isDecision } from "./decision-wire.ts";
import { hex, isApprovalRecord, isPermissionsV2, only, u64 } from "./shared-wire.ts";
import { isPolicyRecord } from "./policy-record.ts";

export { isDecision, isPermissions } from "./decision-wire.ts";
export { hex, u64 } from "./shared-wire.ts";
export type LogVersion = 1 | 2 | 3;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class InvalidLog extends Error {
  constructor() {
    super("invalid permission log");
  }
}

export function invariant(condition: boolean): asserts condition {
  if (!condition) throw new InvalidLog();
}

export function encode(value: unknown): Uint8Array {
  return encoder.encode(JSON.stringify(value));
}

export function decode(bytes: Uint8Array): unknown {
  try {
    const text = decoder.decode(bytes);
    const parsed: unknown = JSON.parse(text);
    const objects: Set<string>[] = [];
    for (const [token, name] of text.matchAll(
      /("(?:[^"\\]|\\.)*")\s*:|"(?:[^"\\]|\\.)*"|[{}]/gsu,
    )) {
      if (name !== undefined) {
        const keys = objects.at(-1);
        const key: unknown = JSON.parse(name);
        invariant(typeof key === "string" && keys !== undefined && !keys.has(key));
        keys.add(key);
      } else if (token === "{") {
        objects.push(new Set());
      } else if (token === "}") {
        objects.pop();
      }
    }
    return parsed;
  } finally {
    bytes.fill(0);
  }
}

export const updateRequired = new Error("permission log update required");
export const permissionLogUpdateMessage =
  "この権限ログには新しい形式の記録があります。アプリを更新してから、もう一度試してください。";

/** t507 のマニフェストの項目。 */
const scopedSecretRules = "94103ad03b2af816c91a2d600f20684a4a89b4f6daed1b42fd2952c98837fff7";

/**
 * 範囲のある secret の三つの形（`issue_secret` の範囲と期限、`cancel_secret`、チェックポイントの `bunker`）は、署名済みの
 * ヘッダの規則が t507 の項目以後のときだけ読む。それより前の規則、または規則の印が無いものは、前と同じ扱いのまま
 * （公開済みの復旧の X を、後の版が読めるようにしない。docs/i6-log-repair.md「公開済みの復旧の再読」）。
 */
export const readsScopedSecrets = (rulesId: string | undefined): boolean =>
  isSyncRulesFrom(rulesId, scopedSecretRules);

/** t508 のマニフェストの項目。 */
const decryptAllRules = "cf6069e50f12bdb2dec1383d9a70289942bf9047328bba3787e93c786999e59f";

/**
 * DM の読み取り（`decryptAll`）を持つ記録とチェックポイントは、署名済みのヘッダの規則が t508 の項目以後のときだけ読む。
 * それより前の規則の下では、前と同じく不正な記録のまま。
 * チェックポイントが持つ仮の記録も、それより前の規則の下では、失敗の種類まで前と同じに読む。
 */
export const readsDecryptAll = (rulesId: string | undefined): boolean =>
  isSyncRulesFrom(rulesId, decryptAllRules);

/**
 * 新しい接続の確定が、前の接続の許可を必ず置き換えるか（permission-state.ts）。確定の記録（または、確定を畳み込んだ
 * チェックポイント）のヘッダの規則で決める。前の規則の確定は、前と同じに畳み込む。
 */
export const replacesOnConnect = readsDecryptAll;

/** チェックポイントが持つアプリの許可。 */
export const isPermissionsUnder = (
  rulesId: string | undefined,
  value: unknown,
): value is PermissionsV2 => isPermissionsV2(value, { decryptAll: readsDecryptAll(rulesId) });

/** `decryptAll` を持てるのは、承認し直しと、その取り消しだけ（decision-wire.ts）。 */
function namesDecryptAll(record: LogRecord): boolean {
  if (record.kind === "approve_session")
    return "permissionsV2" in record.effect && record.effect.permissionsV2.decryptAll !== undefined;
  return (
    record.kind === "restrict" &&
    record.effect.kind === "revoke_scope" &&
    "decryptAll" in record.effect.scope
  );
}

export function encodeLogRecord(record: LogRecord, version: LogVersion = 1): Uint8Array {
  invariant(isLogRecord(record, version));
  return encode({ ...record, v: version });
}

export function readLogRecord(bytes: Uint8Array): LogRecord {
  return readVersionedLogRecord(bytes).record;
}

export function readVersionedLogRecord(
  bytes: Uint8Array,
  signerKey?: string,
  /** The rules named by the signed header of the entry. */
  rulesId?: string,
): {
  record: LogRecord;
  version: LogVersion;
} {
  const value = decode(bytes);
  invariant(isRecord(value));
  const { v, ...record } = value;
  const version = v === undefined ? 1 : v;
  invariant(u64(version) && version > 0);
  if (!supportedVersion(version)) throw updateRequired;
  const { kind } = record;
  const scoped = readsScopedSecrets(rulesId);
  if (typeof kind === "string" && !Object.hasOwn(recordKinds, kind)) throw updateRequired;
  if (kind === "cancel_secret" && !scoped) throw updateRequired;
  if (version === 3 && signerKey !== undefined && kind === "approve_session")
    invariant(record["signerKey"] === signerKey);
  invariant(isLogRecord(record, version));
  invariant(scoped || record.kind !== "issue_secret" || record.expiresAt === undefined);
  invariant(!namesDecryptAll(record) || readsDecryptAll(rulesId));
  return { record, version };
}

export function supportedVersion(x: number): x is LogVersion {
  return x === 1 || x === 2 || x === 3;
}

const recordKinds = {
  decision: true,
  retry: true,
  confirm: true,
  cancel: true,
  restrict: true,
  issue_secret: true,
  cancel_secret: true,
  approve_session: true,
  confirm_session: true,
  cancel_session: true,
  approval_pending: true,
  approval_choice: true,
  approval_once: true,
  job_history: true,
  logout_settled: true,
  security_event: true,
  security_gap: true,
  security_cursor: true,
} satisfies Record<LogRecord["kind"], true>;

export function isLogRecord(x: unknown, version: LogVersion = 1): x is LogRecord {
  return (
    isDecision(x, version) ||
    (isRecord(x) &&
      (isApprovalRecord(x, version) ||
        (version === 3 && isPolicyRecord(x)) ||
        isIssueSecret(x, version) ||
        (version >= 2 &&
          x["kind"] === "cancel_secret" &&
          only(x, "kind secret") &&
          hex(x["secret"]))))
  );
}

/** The scope and the deadline come together, and only from version 2. */
function isIssueSecret(x: Record<string, unknown>, version: LogVersion): boolean {
  if (x["kind"] !== "issue_secret" || !hex(x["secret"])) return false;
  return (
    only(x, "kind secret") ||
    (version >= 2 &&
      only(x, "kind secret permissionsV2 expiresAt") &&
      isPermissionsV2(x["permissionsV2"]) &&
      u64(x["expiresAt"]))
  );
}

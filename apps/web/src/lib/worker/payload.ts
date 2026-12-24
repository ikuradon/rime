import type { PushMessage } from "@rime/api-types";

const HEX32 = /^[0-9a-f]{64}$/u;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hex(value: unknown): value is string {
  return typeof value === "string" && HEX32.test(value);
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * 復号済みの Web Push の本文を PushMessage に作り直す。形が違うものは null（SW は無視する）。
 * push は起こすための目印だけで、ここで取り出す値も ID と数だけ。
 */
export type OperationalPush = Exclude<PushMessage, { type: "notification_probe" }>;

export function parsePushMessage(data: unknown): OperationalPush | null {
  if (!record(data)) return null;
  switch (data["type"]) {
    case "job":
      return hex(data["job_id"]) && hex(data["account_id"]) && count(data["deadline"])
        ? {
            type: "job",
            job_id: data["job_id"],
            account_id: data["account_id"],
            deadline: data["deadline"],
            // 順番を決めるだけの値。無くても、読めなくても、要求は処理する。
            ...(hex(data["lane"]) && { lane: data["lane"] }),
          }
        : null;
    case "enrollment":
      return hex(data["enrollment_id"])
        ? { type: "enrollment", enrollment_id: data["enrollment_id"] }
        : null;
    case "devices_changed":
      if (!hex(data["account_id"])) return null;
      // F9 の開始通知だけが件数を持つ。形が違えば件数は捨て、通常の一覧の更新として扱う。
      return count(data["repair_target_count"])
        ? {
            type: "devices_changed",
            account_id: data["account_id"],
            repair_target_count: data["repair_target_count"],
          }
        : { type: "devices_changed", account_id: data["account_id"] };
    case "sync":
      return hex(data["account_id"]) && count(data["head"])
        ? { type: "sync", account_id: data["account_id"], head: data["head"] }
        : null;
    case "revoked":
      return hex(data["account_id"]) && hex(data["device_key"])
        ? { type: "revoked", account_id: data["account_id"], device_key: data["device_key"] }
        : null;
    default:
      return null;
  }
}

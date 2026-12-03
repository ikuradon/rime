// oxlint-disable eslint/max-classes-per-file -- 交代の結果の種類（交代しなかったという応答）を、その要求を送る制御の隣に置く
// F9 の復旧の回の制御（docs/i6-log-repair.md の「復旧の順序と確定点」の 3）。署名はキットの鍵だけで行い、
// 失効の対象の集合はクライアントから送らない（件数と digest だけ。サーバが独立に再計算する）。
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import type {
  LogRepairControl,
  LogRepairRange,
  LogRepairReply,
  LogRepairRound,
  LogRepairTargets,
  RepairEnrollment,
} from "@rime/api-types";
import { isRecord } from "../api/error.ts";
import { ApiFailure, opId, type ApiClient } from "../api/index.ts";
import { hex, u64 } from "./wire.ts";

const CONTROL = "/v1/sync/log-repair";
const TARGETS = new TextEncoder().encode("rime/sync/v1/repair-targets");

/** core の `set_commitment` と同じ（ソートした一意の鍵、件数は u64 の big endian）。 */
export function targetCommitment(keys: readonly string[]): LogRepairTargets {
  const unique = [...new Set(keys)].toSorted();
  if (!unique.every((key) => /^[0-9a-f]{64}$/u.test(key))) throw new ApiFailure("invalid_request");
  const hash = sha256.create();
  hash.update(TARGETS);
  const count = new Uint8Array(8);
  new DataView(count.buffer).setBigUint64(0, BigInt(unique.length));
  hash.update(count);
  for (const key of unique) hash.update(hexToBytes(key));
  return { count: unique.length, digest: bytesToHex(hash.digest()) };
}

function head(value: unknown): boolean {
  return isRecord(value) && u64(value["seq"]) && hex(value["hash"]);
}

function round(value: unknown): value is LogRepairRound {
  if (!isRecord(value)) return false;
  const range = value["range"];
  return (
    hex(value["store"]) &&
    hex(value["account_id"]) &&
    hex(value["repair_id"]) &&
    u64(value["generation"]) &&
    u64(value["expires_at"]) &&
    u64(value["registration_version"]) &&
    isRecord(range) &&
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

export function isLogRepairReply(value: unknown): value is LogRepairReply {
  if (!isRecord(value)) return false;
  switch (value["result"]) {
    case "available":
      return u64(value["generation"]);
    case "begun":
      return (
        round(value["round"]) &&
        hex(value["kit"]) &&
        Array.isArray(value["registrations"]) &&
        value["registrations"].every(registration) &&
        u64(value["member_version"]) &&
        Array.isArray(value["expired_kits"]) &&
        value["expired_kits"].every(hex) &&
        u64(value["repair_target_count"])
      );
    case "revoked":
      return u64(value["member_version"]);
    case "cancelled":
      return true;
    default:
      return false;
  }
}

export type Begun = Extract<LogRepairReply, { result: "begun" }>;

/** 交代の要求に、サーバが読める応答で交代しなかったと答えた（結果は分かっている。送り直さない）。 */
export class RepairTakeoverDeclined extends Error {
  constructor() {
    super("conflict");
    this.name = "RepairTakeoverDeclined";
  }
}

/**
 * 世代 0 の照会に、サーバが読める `available` で答えた（占有中の回が無い。自分の要求への応答）。既存の呼び出し側が
 * 見る `conflict` のまま、HTTP 409（規則の更新・head の不一致など）や照会に合わない応答と区別できるようにする。
 */
export class RepairRoundAbsent extends ApiFailure {
  constructor() {
    super("conflict");
    this.name = "RepairRoundAbsent";
  }
}

/** 一つの要求を同じ op_id で送り直せる形で持つ（応答を失ったときに同じ確定へ収束させる）。 */
export class RepairControl {
  constructor(private readonly api: ApiClient) {}

  private async post(body: LogRepairControl): Promise<LogRepairReply> {
    const reply = await this.api.request<unknown>("POST", CONTROL, body);
    if (!isLogRepairReply(reply)) throw new ApiFailure("invalid_response");
    return reply;
  }

  /**
   * 回を始める。別の回が占有していて自分の回でなければ、サーバはその回を返す（適格なキットの照会）。
   * 世代が古ければ一度だけ、示された世代で同じ範囲を送り直す。
   */
  async begin(
    accountId: string,
    range: LogRepairRange,
    generation = 1,
    replace?: LogRepairRound,
  ): Promise<Begun> {
    let next = generation;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- the second request depends on the first reply
      const reply = await this.post({
        action: "begin",
        op_id: opId(),
        account_id: accountId,
        repair_id: opId(),
        generation: next,
        range,
        ...(replace === undefined ? {} : { replace }),
      });
      if (reply.result === "begun") return reply;
      if (reply.result !== "available" || reply.generation === next) break;
      next = reply.generation;
    }
    throw new ApiFailure("conflict");
  }

  /**
   * 原子的な交代（docs/i6-log-repair.md「別の根拠による中止・交代」）。占有中の回 `replace` の中止と、このキットの
   * 新しい回（次の世代）の開始を一つの要求で送り、サーバが同じ確定の中で比較する。本文（`repairId` と `operation`）は
   * 呼び出し側が持つので、結果が分からなかった交代は同じ本文と op_id で送り直せる（サーバは保存済みの応答を返す）。
   * 世代を変えて送り直すことはしない（`begin` と違い、示された世代で別の要求を作らない）。
   */
  async takeover(
    accountId: string,
    range: LogRepairRange,
    replace: LogRepairRound,
    repairId: string,
    operation: string,
  ): Promise<Begun> {
    const reply = await this.post({
      action: "begin",
      op_id: operation,
      account_id: accountId,
      repair_id: repairId,
      generation: replace.generation + 1,
      range,
      replace,
    });
    // 交代した回の応答だけを受け取る。`available` と別の回の応答は、この要求で交代しなかったとサーバが答えた。
    // 開始の要求に合わない種類の応答は、読めない応答と同じに扱う（結果不明。同じ本文と op_id の再送で確かめる）。
    if (reply.result === "begun" && reply.round.repair_id === repairId) return reply;
    if (reply.result === "available" || reply.result === "begun")
      throw new RepairTakeoverDeclined();
    throw new ApiFailure("invalid_response");
  }

  /**
   * 占有中の回の照会（一回だけ）。今の回の世代を送るので、その回が終わっていれば `available` になり、
   * 新しい回は始まらない。始まっていない・別の回・別のキットなら止める。
   */
  async query(accountId: string, range: LogRepairRange, pinned: LogRepairRound): Promise<Begun> {
    const reply = await this.post({
      action: "begin",
      op_id: opId(),
      account_id: accountId,
      repair_id: opId(),
      generation: pinned.generation,
      range,
    });
    if (
      reply.result !== "begun" ||
      reply.round.repair_id !== pinned.repair_id ||
      reply.round.generation !== pinned.generation
    )
      throw new ApiFailure("conflict");
    return reply;
  }

  /**
   * 回を始めずに、占有中の回を照会する（L129-2 の保留中の照会を含む）。世代 0 は次の世代にならないので、
   * 回が無ければ `available` が返り、新しい回は始まらない。占有中でなければ止める。
   */
  async discover(accountId: string, range: LogRepairRange): Promise<Begun> {
    const reply = await this.post({
      action: "begin",
      op_id: opId(),
      account_id: accountId,
      repair_id: opId(),
      generation: 0,
      range,
    });
    if (reply.result === "available") throw new RepairRoundAbsent();
    if (reply.result !== "begun") throw new ApiFailure("conflict");
    return reply;
  }

  /** 失効の確定。同じ本文と op_id の再送は保存済みの応答を返す。 */
  revokeBody(
    target: LogRepairRound,
    memberVersion: number,
    authors: readonly string[],
    descendants: readonly string[],
    operation = opId(),
  ): Extract<LogRepairControl, { action: "revoke" }> {
    return {
      action: "revoke",
      op_id: operation,
      round: target,
      member_version: memberVersion,
      authors: targetCommitment(authors),
      descendants: targetCommitment(descendants),
    };
  }

  async revoke(body: Extract<LogRepairControl, { action: "revoke" }>): Promise<number> {
    const reply = await this.post(body);
    if (reply.result !== "revoked") throw new ApiFailure("invalid_response");
    return reply.member_version;
  }

  /** 回の中止。結果が分からなかった中止は、同じ本文と `operation`（op_id）で送り直すと保存済みの応答が返る。 */
  async cancel(target: LogRepairRound, operation = opId()): Promise<void> {
    const reply = await this.post({ action: "cancel", op_id: operation, round: target });
    if (reply.result !== "cancelled") throw new ApiFailure("invalid_response");
  }
}

// F9 の診断（docs/i6-log-repair.md の手順 1・2）。キットが現行の読み手で権限ログを読み、最初に止まった X を
// 確かめる。通信の途絶・取得できない部品・公開の署名や鎖の失敗は X の証拠にしない。
import {
  currentSyncRules,
  type EpochPart,
  type SyncEntry,
  type SyncHead,
  type SyncKeyWraps,
  type SyncRecords,
} from "@rime/api-types";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import { firstLocalLog, readLatest, sameHead, type Reader } from "./read.ts";
import { unverifiedLogBasis, type LogBasis } from "./log-basis.ts";
import type { LocalLog } from "./store.ts";
import type { Checkpoint, LogRepairWasm, RepairRangeInput } from "./wasm.ts";
import { hex, invariant, u64 } from "./wire.ts";

/** 診断で読む X〜H の上限（公開鎖の照合の負荷を抑える）。超えたら止める。 */
export const MAX_REPAIR_ENTRIES = 4096;
/** 上限の値。製品は変えない。試験だけが境目を小さな範囲で確かめるために縮める。 */
export const repairLimits = { entries: MAX_REPAIR_ENTRIES };
/** H を固定する前に未登録の境界として渡す値（begin が実際の境界を返す）。 */
const OPEN_REGISTRATION_VERSION = Number.MAX_SAFE_INTEGER;

export type RangeEntry = RepairRangeInput["entries"][number];

export type RepairStopReason =
  /** 公開の署名・鎖・書込み資格を検証できない。X の証拠にしない。 */
  | "public"
  /** 範囲に印のない記録や別の互換系列がある。この方法では復旧しない。 */
  | "rules"
  /** サーバの規則が配布した規則と合わない、または申告がない。 */
  | "server_rules"
  /** 範囲が大きすぎる。 */
  | "size"
  /** このキットが対象に入る、または P の世代の状態を持たない。 */
  | "kit";

export class RepairUnavailable extends Error {
  constructor(readonly reason: RepairStopReason) {
    super(`log repair unavailable: ${reason}`);
    this.name = "RepairUnavailable";
  }
}

export interface FailedLog {
  /** P までを検証した行（P の世代の封を持つなら状態も）。 */
  previous: LocalLog;
  failed: SyncHead;
  head: SyncHead;
  entries: RangeEntry[];
  /** 公開鎖から求めた S（書いた端末と委任した端末）。begin の前の見込み。 */
  authors: string[];
}

export type Diagnosis = { kind: "readable"; row: LocalLog } | ({ kind: "failed" } & FailedLog);

function entryHeader(entry: RangeEntry) {
  return entry.kind === "record" ? entry.record.header : entry.header;
}

async function piece<T>(api: ApiClient, target: string): Promise<T> {
  try {
    return await api.request<T>("GET", target);
  } catch (error) {
    // 取得できない部品は壊れた checkpoint の証拠にしない。
    throw error instanceof ApiFailure ? error : new ApiFailure("invalid_response");
  }
}

async function fullCheckpoint(
  api: ApiClient,
  entry: Extract<SyncEntry, { kind: "checkpoint" }>,
): Promise<RangeEntry> {
  const { header, checkpoint: info } = entry;
  invariant(u64(info.part_count) && u64(info.wrap_count) && u64(header.seq));
  const parts: EpochPart[] = [];
  for (let index = 0; index < info.part_count; index += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- bounded sequential reads on a phone
    parts.push(await piece(api, `/v1/sync/checkpoints/${header.seq}/parts/${index}`));
  }
  const { wraps } = await piece<SyncKeyWraps>(api, `/v1/sync/checkpoints/${header.seq}/wraps`);
  invariant(Array.isArray(wraps) && wraps.length === info.wrap_count);
  return { kind: "checkpoint", header, info, parts, wraps } satisfies RangeEntry & Checkpoint;
}

/** P の後から今の head までを公開のまま読む（平文は開かない）。 */
/**
 * `last`（含む）を渡すと、その位置までしか読まない（N の再開: X〜H と H+1 の一件だけ。H+1 の後の記録は読まない）。
 * 上限は X〜H の件数に対して数え、`last` のときは H+1 の一件を別に受け取る。
 */
export async function rangeAfter(
  api: ApiClient,
  previous: SyncHead,
  last?: number,
): Promise<{ entries: RangeEntry[]; head: SyncHead }> {
  const entries: RangeEntry[] = [];
  const cap = repairLimits.entries + (last === undefined ? 0 : 1);
  let at = previous;
  for (;;) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each page is pinned to the previous end
    const page = await api.request<SyncRecords>("GET", `/v1/sync/records/after/${at.seq}`);
    invariant(
      Array.isArray(page.records) &&
        page.records.length <= 256 &&
        u64(page.head.seq) &&
        hex(page.head.hash) &&
        page.head.seq >= at.seq,
    );
    for (const entry of page.records) {
      const header = entry.kind === "record" ? entry.record.header : entry.header;
      if (last !== undefined && header.seq > last) return { entries, head: at };
      if (entries.length >= cap) throw new RepairUnavailable("size");
      invariant(header.seq === at.seq + 1);
      // oxlint-disable-next-line eslint/no-await-in-loop -- checkpoint parts are read in order
      entries.push(entry.kind === "record" ? entry : await fullCheckpoint(api, entry));
      at = { seq: header.seq, hash: "" };
    }
    if (last !== undefined && at.seq >= last) return { entries, head: at };
    if (page.records.length === 0 || at.seq >= page.head.seq) {
      invariant(at.seq === page.head.seq);
      return { entries, head: page.head };
    }
  }
}

/** 一件だけを返す読み手で、本物の読取りを X に当てる（失敗が X そのものにあることを確かめる）。 */
async function failsAt(reader: Reader, row: LocalLog, entry: RangeEntry): Promise<boolean> {
  const header = entryHeader(entry);
  const replay: SyncEntry =
    entry.kind === "record"
      ? entry
      : { kind: "checkpoint", header: entry.header, checkpoint: entry.info };
  const parts = entry.kind === "checkpoint" ? entry.parts : [];
  const wraps = entry.kind === "checkpoint" ? entry.wraps : [];
  const served = (target: string): unknown => {
    if (target === `/v1/sync/records/after/${row.head.seq}`)
      return { records: [replay], head: { seq: header.seq, hash: "0".repeat(64) } };
    const match = /^\/v1\/sync\/checkpoints\/\d+\/parts\/(\d+)$/u.exec(target);
    if (match?.[1] !== undefined) return parts[Number(match[1])];
    if (target.endsWith("/wraps")) return { wraps };
    throw new ApiFailure("not_found");
  };
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- the replay keeps the clock and identity of the real client
  const api: ApiClient = Object.create(reader.api);
  api.request = <T>(_method: string, target: string) =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- served from data already read
    Promise.resolve().then(() => served(target) as T);
  const copy = structuredClone(row);
  try {
    await readLatest({ ...reader, api }, copy, 0);
    return false;
  } catch (error) {
    // 読み直しの最後の head は架空なので、X を読めた場合だけここで不一致になる。
    return !(error instanceof ApiFailure) && sameHead(copy.head, row.head);
  }
}

/** 現行の規則と範囲の公開の証拠を照合し、X と H と S の見込みを返す。 */
function checkRange(
  wasm: LogRepairWasm,
  row: LocalLog,
  entries: RangeEntry[],
  head: SyncHead,
): { failed: SyncHead; authors: string[] } {
  const anchor = wasm.TrustAnchor.fromBytes(row.anchor);
  try {
    const first = entries[0];
    invariant(first !== undefined);
    let failed: SyncHead;
    try {
      const next =
        first.kind === "record"
          ? anchor.extend([first.record.header], row.members)
          : anchor.follow(first);
      failed = next.head;
      next.free();
    } catch {
      throw new RepairUnavailable("public");
    }
    let range;
    try {
      range = wasm.checkRepairRange(anchor, {
        boundary: { failed, head, registration_version: OPEN_REGISTRATION_VERSION },
        entries,
        registrations: [],
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      throw new RepairUnavailable(/repair rules|sync rules/u.test(message) ? "rules" : "public");
    }
    try {
      return { failed, authors: range.authors };
    } finally {
      range.free();
    }
  } finally {
    anchor.free();
  }
}

/** サーバが申告する現在の規則が、このリリースの規則と一致することを確かめる。 */
export async function checkServerRules(api: ApiClient): Promise<void> {
  const info = await api.server();
  if (info.rules_id !== currentSyncRules().rules_id) throw new RepairUnavailable("server_rules");
}

/** 公開の頁を P で切って見せる読み手（P より後を読ませず、P までの公開鎖だけを検証する）。 */
export function until(api: ApiClient, previous: SyncHead): ApiClient {
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- keeps the real client's clock and signer
  const bounded: ApiClient = Object.create(api);
  bounded.request = async <T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    target: string,
    body?: object,
  ) => {
    const reply = await api.request<T>(method, target, body);
    if (!target.startsWith("/v1/sync/records/after/")) return reply;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- validated by readLatest
    const page = reply as unknown as SyncRecords;
    const records = page.records.filter(
      (entry) => (entry.kind === "record" ? entry.record.header : entry.header).seq <= previous.seq,
    );
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- same page shape
    return { records, head: page.head.seq > previous.seq ? previous : page.head } as unknown as T;
  };
  return bounded;
}

/**
 * 停止した端末の照合情報（設計の手順 1）。同じアカウントで、同じ鎖の上の位置（seq と hash）であることを、
 * その位置で切った公開鎖の読み直しで確かめる。読めた位置 `limit` より先の申告は受け付けない。
 */
async function checkBasis(
  reader: Reader,
  anchor: Uint8Array,
  basis: LogBasis,
  limit: SyncHead,
): Promise<void> {
  if (basis.accountId !== reader.accountId || basis.head.seq > limit.seq) throw unverifiedLogBasis;
  const row = firstLocalLog(reader.wasm, anchor);
  if (row.head.seq > basis.head.seq) throw unverifiedLogBasis;
  try {
    await readLatest(
      { ...reader, api: until(reader.api, basis.head) },
      row,
      0,
      undefined,
      basis.head,
    );
  } catch (error) {
    if (error instanceof ApiFailure && error.code !== "conflict") throw error;
    throw unverifiedLogBasis;
  }
  if (!sameHead(row.head, basis.head)) throw unverifiedLogBasis;
}

export async function diagnoseLog(
  reader: Reader & { wasm: LogRepairWasm },
  anchor: Uint8Array,
  basis?: LogBasis,
): Promise<Diagnosis> {
  if (basis !== undefined && basis.accountId !== reader.accountId) throw unverifiedLogBasis;
  const row = firstLocalLog(reader.wasm, anchor);
  let failure: unknown;
  try {
    await readLatest(reader, row, 0);
  } catch (error) {
    if (error instanceof ApiFailure) throw error;
    failure = error;
  }
  if (failure === undefined) {
    if (basis !== undefined) await checkBasis(reader, anchor, basis, row.head);
    return { kind: "readable", row };
  }
  const { entries, head } = await rangeAfter(reader.api, row.head);
  const first = entries[0];
  // oxlint-disable-next-line typescript/only-throw-error -- rethrows the reader's own failure unchanged
  if (first === undefined || !(await failsAt(reader, row, first))) throw failure;
  const { failed, authors } = checkRange(reader.wasm, row, entries, head);
  if (basis !== undefined) await checkBasis(reader, anchor, basis, row.head);
  return { kind: "failed", previous: row, failed, head, entries, authors };
}

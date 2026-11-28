import type { SecurityChange, SecurityChanges, SecurityEventKind } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import { isRecord } from "../api/error.ts";

/**
 * セキュリティの出来事（監査フィード、設計 5.8）の読み取り。表示のためだけに読む。
 * サーバの応答は信じず、形・連番の範囲・順序を確かめてから使う。1 つでも外れたら、そのページ全体を捨てる
 * （一部だけ表示して「全部そろっている」ように見せない）。秘密・要求の中身はフィードに入らない。
 */

/** JSON の数値として正確に表せる最大の連番（サーバの `MAX_SECURITY_SEQ` と同じ）。 */
export const MAX_SECURITY_SEQ = Number.MAX_SAFE_INTEGER;
/** 1 ページの上限（サーバの `MAX_SECURITY_CHANGES`）。 */
export const MAX_PAGE_ENTRIES = 100;
/** 1 回の表示で読むページの上限。超えたら途中までと明示する。 */
export const MAX_PAGES = 100;

const HEX32 = /^[0-9a-f]{64}$/u;
/** 連番 8 バイト＋タグ 32 バイトの 16 進。端末は中身を解釈しない（不透明な値）。 */
const CURSOR = /^[0-9a-f]{80}$/u;
const EVENT_KINDS: readonly SecurityEventKind[] = [
  "device_added",
  "device_revoked",
  "key_imported",
  "transfer_in",
  "transfer_out",
];

export interface AuditPage {
  entries: SecurityChange[];
  endCursor: string;
  endSeq: number;
  oldestAvailableSeq?: number;
}

export interface AuditFeed {
  entries: SecurityChange[];
  endSeq: number;
  oldestAvailableSeq?: number;
  /** ページの上限で止まった。末尾（新しい側）の続きがある。 */
  partial: boolean;
}

function invalid(): never {
  throw new ApiFailure("invalid_response");
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

/** 0 以上 2^53-1 以下の整数。小数・負数・文字列・2^53 以上（丸めで別の番号と同じになる値）を拒否する。 */
function seqNumber(value: unknown, min: number): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= min &&
    value <= MAX_SECURITY_SEQ
  );
}

/** JS の `Date` が表せる最大の時刻（秒）。これを超える時刻は描画で例外になるので、解析で拒否する。 */
export const MAX_DATE_SECONDS = 8_640_000_000_000;

function dateSeconds(value: unknown): value is number {
  return seqNumber(value, 0) && value <= MAX_DATE_SECONDS;
}

function hex32(value: unknown): value is string {
  return typeof value === "string" && HEX32.test(value);
}

function isEventKind(value: unknown): value is SecurityEventKind {
  return typeof value === "string" && EVENT_KINDS.some((kind) => kind === value);
}

function readEntry(raw: unknown): SecurityChange {
  if (!isRecord(raw)) return invalid();
  if (raw["kind"] === "fact") {
    const keys = ["kind", "seq", "source_id", "event_kind", "occurred_at", "actor", "target"];
    const { seq, source_id: sourceId, event_kind: eventKind, occurred_at: at } = raw;
    const { actor, target } = raw;
    if (
      !exactKeys(raw, keys) ||
      keys.some((key) => !(key in raw)) ||
      !seqNumber(seq, 1) ||
      !hex32(sourceId) ||
      !isEventKind(eventKind) ||
      !dateSeconds(at) ||
      !(actor === null || hex32(actor)) ||
      !hex32(target)
    )
      return invalid();
    return {
      kind: "fact",
      seq,
      source_id: sourceId,
      event_kind: eventKind,
      occurred_at: at,
      actor,
      target,
    };
  }
  if (raw["kind"] === "gap") {
    const keys = ["kind", "from_seq", "through_seq", "reason"];
    const { from_seq: from, through_seq: through, reason } = raw;
    if (
      !exactKeys(raw, keys) ||
      keys.some((key) => !(key in raw)) ||
      !seqNumber(from, 1) ||
      !seqNumber(through, 1) ||
      // 逆順の範囲（from が through より大きい）は拒否する。
      from > through ||
      !(reason === "retention" || reason === "unresolved_restore")
    )
      return invalid();
    return { kind: "gap", from_seq: from, through_seq: through, reason };
  }
  return invalid();
}

const first = (entry: SecurityChange): number =>
  entry.kind === "fact" ? entry.seq : entry.from_seq;
const last = (entry: SecurityChange): number =>
  entry.kind === "fact" ? entry.seq : entry.through_seq;

function readHead(value: unknown): {
  entries: unknown[];
  endCursor: string;
  endSeq: number;
  oldest: number | undefined;
} {
  if (
    !isRecord(value) ||
    !exactKeys(value, ["entries", "end_cursor", "end_seq", "oldest_available_seq"])
  )
    return invalid();
  const { entries, end_cursor: endCursor, end_seq: endSeq, oldest_available_seq: oldest } = value;
  if (
    !Array.isArray(entries) ||
    entries.length > MAX_PAGE_ENTRIES ||
    typeof endCursor !== "string" ||
    !CURSOR.test(endCursor) ||
    !seqNumber(endSeq, 0) ||
    !(oldest === undefined || seqNumber(oldest, 1))
  )
    return invalid();
  return { entries, endCursor, endSeq, oldest };
}

/**
 * 1 ページを確かめる。`after` は、このページを要求した位置の連番（最初は 0）。
 * 項目は `after` より後で、昇順・重なりなし。`end_seq` は項目の最後以上で、`after` から戻らない。
 */
export function parseAuditPage(value: unknown, after: number): AuditPage {
  const { entries, endCursor, endSeq, oldest } = readHead(value);
  if (endSeq < after) return invalid();
  const read = entries.map((raw) => readEntry(raw));
  let previous = after;
  for (const entry of read) {
    // 昇順で、重ならず、要求した位置より後。
    if (first(entry) <= previous) return invalid();
    previous = last(entry);
  }
  if (previous > endSeq) return invalid();
  return {
    entries: read,
    endCursor,
    endSeq,
    ...(oldest === undefined ? {} : { oldestAvailableSeq: oldest }),
  };
}

export interface FeedSource {
  request<T>(method: "GET", target: string): Promise<T>;
}

/**
 * フィードを `0` から読み切る。サーバは端末ごとの読み取り位置を持たず、`0` への巻き戻しは再読として許される（5.8）。
 * 端末の取り込み位置の保存（暗号化ログへの追記）は、この画面では行わない。
 * 読み切りは、`end_seq` が直前の位置と一致したとき。進まないのに項目がある・戻る応答は拒否する。
 */
export async function readAuditFeed(source: FeedSource): Promise<AuditFeed> {
  const entries: SecurityChange[] = [];
  const ids = new Set<string>();
  let cursor = "0";
  let after = 0;
  let oldest: number | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- 次のページの位置は前のページの応答で決まる
    const raw = await source.request<SecurityChanges>(
      "GET",
      `/v1/security-changes/after/${cursor}`,
    );
    const parsed = parseAuditPage(raw, after);
    // 2 ページ目以降（最初のリテラル `0` を除く）は、位置が変わらないなら同じ token、進むなら違う token。
    // token の中身は解釈しない（HMAC の検証はサーバの仕事）。矛盾した応答だけを見つける。
    if (cursor !== "0" && (parsed.endSeq === after) !== (parsed.endCursor === cursor))
      return invalid();
    for (const entry of parsed.entries) {
      if (entry.kind === "fact") {
        // 同じ事実を二度出さない（source_id は事実の識別子）。
        if (ids.has(entry.source_id)) return invalid();
        ids.add(entry.source_id);
      }
      entries.push(entry);
    }
    if (parsed.oldestAvailableSeq !== undefined)
      oldest = Math.min(oldest ?? parsed.oldestAvailableSeq, parsed.oldestAvailableSeq);
    if (parsed.endSeq === after) {
      // 進まないページに項目があるのは、位置の約束を破っている。
      if (parsed.entries.length > 0) return invalid();
      return {
        entries,
        endSeq: after,
        ...(oldest === undefined ? {} : { oldestAvailableSeq: oldest }),
        partial: false,
      };
    }
    after = parsed.endSeq;
    cursor = parsed.endCursor;
  }
  return {
    entries,
    endSeq: after,
    ...(oldest === undefined ? {} : { oldestAvailableSeq: oldest }),
    partial: true,
  };
}

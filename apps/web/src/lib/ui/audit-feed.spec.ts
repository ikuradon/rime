import { expect, test } from "vite-plus/test";
import { ApiFailure } from "../api/index.ts";
import {
  MAX_DATE_SECONDS,
  MAX_PAGE_ENTRIES,
  MAX_PAGES,
  MAX_SECURITY_SEQ,
  parseAuditPage,
  readAuditFeed,
} from "./audit-feed.ts";

const id = (n: number): string => n.toString(16).padStart(64, "0");
const cursor = (n: number): string => n.toString(16).padStart(80, "a");
const fact = (seq: number, extra: Record<string, unknown> = {}) => ({
  kind: "fact",
  seq,
  source_id: id(seq),
  event_kind: "device_added",
  occurred_at: 1_790_000_000 + seq,
  actor: id(0xa1),
  target: id(0xb2),
  ...extra,
});
const gap = (from: number, through: number, reason = "retention") => ({
  kind: "gap",
  from_seq: from,
  through_seq: through,
  reason,
});
const page = (entries: unknown[], endSeq: number, extra: Record<string, unknown> = {}) => ({
  entries,
  end_cursor: cursor(endSeq),
  end_seq: endSeq,
  ...extra,
});

/** 受け付けない値。`expect.hasAssertions()` を持つ試験から呼ぶ。 */
function rejects(value: unknown, after = 0): void {
  expect(() => parseAuditPage(value, after)).toThrow(ApiFailure);
}

test("accepts the contract's examples and keeps them as they are", () => {
  const value = page([fact(4), gap(5, 6, "unresolved_restore")], 6, { oldest_available_seq: 4 });
  const parsed = parseAuditPage(value, 0);
  expect(parsed.entries).toEqual(value.entries);
  expect(parsed.endSeq).toBe(6);
  expect(parsed.oldestAvailableSeq).toBe(4);
  expect(parseAuditPage(page([], 0), 0).entries).toEqual([]);
  // null の行為者はシステムの操作
  expect(parseAuditPage(page([fact(1, { actor: null })], 1), 0).entries).toHaveLength(1);
});

test("rejects a sequence number above 2^53-1, and accepts exactly 2^53-1", () => {
  expect(MAX_SECURITY_SEQ).toBe(2 ** 53 - 1);
  const top = page([fact(MAX_SECURITY_SEQ, { occurred_at: 1_790_000_000 })], MAX_SECURITY_SEQ);
  expect(parseAuditPage(top, 0).endSeq).toBe(MAX_SECURITY_SEQ);
  // JSON の数値は 2^53 を超えると丸められ、別の番号と同じになる。解析した値で拒否する。
  const text = `{"entries":[{"kind":"fact","seq":9007199254740993,"source_id":"${id(1)}","event_kind":"device_added","occurred_at":1,"actor":null,"target":"${id(2)}"}],"end_cursor":"${cursor(1)}","end_seq":9007199254740993}`;
  rejects(JSON.parse(text));
  rejects(page([fact(2 ** 53)], 2 ** 53));
  rejects(page([fact(1)], 2 ** 53));
  rejects(page([gap(1, 2 ** 53)], MAX_SECURITY_SEQ));
  rejects(page([gap(2 ** 53, 2 ** 53 + 2)], MAX_SECURITY_SEQ));
  rejects(page([], 0, { oldest_available_seq: 2 ** 53 }));
  rejects(page([fact(1, { occurred_at: 2 ** 53 })], 1));
  // 丸めで 2^53 に化ける値も拒否する
  rejects(page([fact(1e300)], 1));
  rejects(page([fact(Number.POSITIVE_INFINITY)], 1));
});

test("rejects a reversed gap range and ranges that are not whole numbers", () => {
  expect.hasAssertions();
  rejects(page([gap(6, 5)], 6));
  rejects(page([gap(10, 2, "unresolved_restore")], 10));
  rejects(page([gap(0, 3)], 3));
  rejects(page([gap(1.5, 3)], 3));
  rejects(page([gap(-1, 3)], 3));
  // 同じ番号一つの範囲はよい
  expect(parseAuditPage(page([gap(5, 5)], 5), 0).entries).toHaveLength(1);
});

test("rejects entries that are out of order, overlapping or not after the requested position", () => {
  expect.hasAssertions();
  rejects(page([fact(3), fact(2)], 3));
  rejects(page([fact(2), fact(2, { source_id: id(99) })], 2));
  rejects(page([gap(1, 4), fact(3)], 4));
  rejects(page([gap(1, 4), gap(4, 6)], 6));
  rejects(page([fact(5)], 5), 5);
  rejects(page([fact(5)], 6), 5);
  // 位置が戻る
  rejects(page([], 3), 4);
  // end_seq が項目より前
  rejects(page([fact(7)], 6));
  expect(parseAuditPage(page([gap(1, 4), fact(5)], 5), 0).entries).toHaveLength(2);
  expect(parseAuditPage(page([fact(6)], 9), 5).endSeq).toBe(9);
});

test("rejects unknown fields, missing fields and wrong types, so a secret cannot ride along", () => {
  expect.hasAssertions();
  rejects({ ...page([], 0), extra: 1 });
  rejects(page([fact(1, { operation: "import:secret" })], 1));
  rejects(page([fact(1, { client_name: "Example" })], 1));
  rejects(page([{ ...gap(1, 2), target: id(3) }], 2));
  const { actor: _actor, ...withoutActor } = fact(1);
  rejects(page([withoutActor], 1));
  rejects(page([fact(1, { actor: undefined })], 1));
  rejects(page([fact(1, { actor: "" })], 1));
  rejects(page([fact(1, { target: null })], 1));
  rejects(page([fact(1, { seq: "1" })], 1));
  rejects(page([fact(1, { event_kind: "device_renamed" })], 1));
  rejects(page([gap(1, 2, "pruned")], 2));
  rejects(page([{ kind: "note", seq: 1 }], 1));
  rejects(page([null], 1));
  rejects(page([fact(1, { source_id: id(0xab).toUpperCase() })], 1));
  rejects(page([fact(1, { source_id: id(1).slice(1) })], 1));
  rejects({ entries: [], end_seq: 0 });
  rejects({ end_cursor: cursor(0), end_seq: 0 });
  rejects(page([], 0, { oldest_available_seq: null }));
  rejects(page([], 0, { oldest_available_seq: 0 }));
  rejects({ ...page([], 0), end_cursor: "0" });
  rejects({ ...page([], 0), end_cursor: cursor(0).toUpperCase() });
  rejects({ ...page([], 0), end_cursor: `${cursor(0)}00` });
  rejects(null);
  rejects([]);
  rejects("entries");
});

test("a page holds at most 100 entries", () => {
  const full = Array.from({ length: MAX_PAGE_ENTRIES }, (_, index) => fact(index + 1));
  expect(parseAuditPage(page(full, MAX_PAGE_ENTRIES), 0).entries).toHaveLength(100);
  rejects(page([...full, fact(101)], 101));
});

function server(pages: unknown[]) {
  const seen: string[] = [];
  let index = 0;
  return {
    seen,
    source: {
      request<T>(method: "GET", target: string): Promise<T> {
        expect(method).toBe("GET");
        seen.push(target);
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        return Promise.resolve(pages[Math.min(index++, pages.length - 1)] as T);
      },
    },
  };
}

test("reads the feed from 0, follows end_cursor, and stops when end_seq stops moving", async () => {
  const { seen, source } = server([
    page([fact(1), gap(2, 3)], 3, { oldest_available_seq: 1 }),
    page([fact(4)], 4),
    page([], 4),
  ]);
  const feed = await readAuditFeed(source);
  expect(seen).toEqual([
    "/v1/security-changes/after/0",
    `/v1/security-changes/after/${cursor(3)}`,
    `/v1/security-changes/after/${cursor(4)}`,
  ]);
  expect(feed.entries).toEqual([fact(1), gap(2, 3), fact(4)]);
  expect(feed).toMatchObject({ endSeq: 4, oldestAvailableSeq: 1, partial: false });
});

test("an empty feed ends at once", async () => {
  const { seen, source } = server([page([], 0)]);
  expect(await readAuditFeed(source)).toEqual({ entries: [], endSeq: 0, partial: false });
  expect(seen).toEqual(["/v1/security-changes/after/0"]);
});

test("a bad later page discards the whole read instead of showing the pages before it", async () => {
  const { source } = server([page([fact(1)], 1), page([fact(2 ** 53)], 2 ** 53)]);
  await expect(readAuditFeed(source)).rejects.toMatchObject({ code: "invalid_response" });
  const reversed = server([page([fact(1)], 1), page([gap(9, 3)], 9)]);
  await expect(readAuditFeed(reversed.source)).rejects.toMatchObject({ code: "invalid_response" });
});

test("rejects a repeated fact, and a page that holds entries without moving forward", async () => {
  const repeated = server([page([fact(1)], 1), page([fact(2, { source_id: id(1) })], 2)]);
  await expect(readAuditFeed(repeated.source)).rejects.toMatchObject({ code: "invalid_response" });
  const stuck = server([page([fact(1)], 1), page([], 1, {})]);
  expect((await readAuditFeed(stuck.source)).entries).toHaveLength(1);
  const lying = server([page([fact(1)], 1), page([fact(1, { source_id: id(7) })], 1)]);
  await expect(readAuditFeed(lying.source)).rejects.toMatchObject({ code: "invalid_response" });
});

test("stops at the page limit and says the read is partial", async () => {
  let next = 0;
  const source = {
    request<T>(): Promise<T> {
      next += 1;
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      return Promise.resolve(page([fact(next)], next) as T);
    },
  };
  const feed = await readAuditFeed(source);
  expect(next).toBe(MAX_PAGES);
  expect(feed.partial).toBe(true);
  expect(feed.entries).toHaveLength(MAX_PAGES);
});

test("a network or server failure is passed on unchanged", async () => {
  const source = {
    request: (): Promise<never> => Promise.reject(new ApiFailure("network")),
  };
  await expect(readAuditFeed(source)).rejects.toMatchObject({ code: "network" });
});

const at = (value: number) => page([fact(1, { occurred_at: value })], 1);

test("F2: a time the Date object cannot show is rejected; the limit itself is accepted", () => {
  expect(MAX_DATE_SECONDS).toBe(8_640_000_000_000);
  expect(parseAuditPage(at(MAX_DATE_SECONDS), 0).entries).toHaveLength(1);
  expect(() => parseAuditPage(at(MAX_DATE_SECONDS + 1), 0)).toThrow(ApiFailure);
  expect(() => parseAuditPage(at(2 ** 53 - 1), 0)).toThrow(ApiFailure);
});

test("F6: from the second page on, the same position keeps the same token and a new position changes it", async () => {
  const advanced = server([page([fact(1)], 1), page([fact(2)], 2), page([], 2)]);
  expect((await readAuditFeed(advanced.source)).endSeq).toBe(2);
  // 位置が変わらないのに token が違う
  const sameSeqNewToken = server([
    page([fact(1)], 1),
    { entries: [], end_cursor: cursor(99), end_seq: 1 },
  ]);
  await expect(readAuditFeed(sameSeqNewToken.source)).rejects.toMatchObject({
    code: "invalid_response",
  });
  // 位置が進んだのに token が同じ
  const newSeqSameToken = server([
    page([fact(1)], 1),
    { entries: [fact(2)], end_cursor: cursor(1), end_seq: 2 },
  ]);
  await expect(readAuditFeed(newSeqSameToken.source)).rejects.toMatchObject({
    code: "invalid_response",
  });
});

test("F6: the first page, read from the literal 0, may answer with any valid token; a re-read from 0 is the same read", async () => {
  const first = server([page([], 0)]);
  expect((await readAuditFeed(first.source)).entries).toEqual([]);
  const again = server([page([fact(1)], 1), page([], 1)]);
  const one = await readAuditFeed(again.source);
  const twoSource = server([page([fact(1)], 1), page([], 1)]);
  expect(await readAuditFeed(twoSource.source)).toEqual(one);
  expect(again.seen[0]).toBe("/v1/security-changes/after/0");
  expect(twoSource.seen[0]).toBe("/v1/security-changes/after/0");
});

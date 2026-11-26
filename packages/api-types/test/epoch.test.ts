// Epoch publishing vectors (`vectors/epoch-digests.json`, written by
// `crates/rime-api/tests/epoch.rs`), recomputed here without Rust: part and
// wrap digests and their roots, and the largest requests' JSON size.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vite-plus/test";

import type * as api from "../src/index.ts";
import {
  MAX_BODY_BYTES,
  MAX_EPOCH_PART_BYTES,
  MAX_EPOCH_PART_TAGS,
  MAX_EPOCH_WRAPS_PER_REQUEST,
  MAX_WRAP_SEALED_BYTES,
} from "../src/index.ts";

interface Bad {
  name: string;
  parts: api.EpochPart[];
  error: string;
}

interface Vectors {
  read: { page: api.SyncRecords; parts: api.EpochPart[]; wraps: api.SyncKeyWrap[]; bad: Bad[] };
  parts: { part: api.EpochPart; digest: string }[];
  parts_root: string;
  wraps: { wrap: api.SyncKeyWrap; digest: string }[];
  wraps_root: string;
  limits: Record<string, number>;
}

const path = new URL("../vectors/epoch-digests.json", import.meta.url);
// eslint-disable-next-line typescript/no-unsafe-type-assertion -- written by rime-api with this shape
const vectors = JSON.parse(readFileSync(path, "utf8")) as Vectors;

const sha256 = (data: Uint8Array): Buffer => createHash("sha256").update(data).digest();
const utf8 = (s: string): Buffer => Buffer.from(s, "utf8");
const hex = (s: string): Buffer => Buffer.from(s, "hex");

function u64(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
}

function tagged(tag: string, items: Buffer[]): string {
  const t = sha256(utf8(tag));
  const h = createHash("sha256").update(t).update(t);
  for (const item of items) {
    h.update(u32(item.length)).update(item);
  }
  return h.digest("hex");
}

function partDigest(p: api.EpochPart): string {
  return tagged("rime/sync/v1/epoch-part", [
    u64(p.epoch),
    u64(p.member_version),
    u64(p.base.seq),
    hex(p.base.hash),
    hex(p.candidate),
    u32(p.index),
    u32(p.total),
    sha256(utf8(p.data)),
    u32(p.unique_tags.length),
    Buffer.concat(p.unique_tags.map((t) => hex(t))),
  ]);
}

function wrapDigest(w: api.SyncKeyWrap): string {
  return tagged("rime/sync/v1/epoch-wrap", [
    u64(w.epoch),
    hex(w.recipient_key),
    hex(w.sender_key),
    sha256(utf8(w.sealed)),
  ]);
}

function root(tag: string, digests: string[]): string {
  return tagged(tag, [u32(digests.length), Buffer.concat(digests.map((d) => hex(d)))]);
}

/** The reader's check (independent of `rime_api::verify_checkpoint`): the error or "ok". */
function verify(
  header: api.SyncRecordHeader,
  info: api.CheckpointInfo,
  parts: api.EpochPart[],
): string {
  const headerOk =
    header.seq === info.base.seq + 1 &&
    header.prev_hash === info.base.hash &&
    header.epoch === info.epoch &&
    header.unique_tags.length === 0;
  const countOk = parts.length === info.part_count && parts.every((p, i) => p.index === i);
  const contextOk = parts.every(
    (p) =>
      p.epoch === info.epoch &&
      p.member_version === info.member_version &&
      p.base.seq === info.base.seq &&
      p.base.hash === info.base.hash &&
      p.candidate === info.candidate &&
      p.total === info.part_count,
  );
  const rootOk =
    root(
      "rime/sync/v1/epoch-parts",
      parts.map((p) => partDigest(p)),
    ) === header.ciphertext_hash;
  const failures: [boolean, string][] = [
    [headerOk, "header"],
    [countOk, "part_count"],
    [contextOk, "part_context"],
    [rootOk, "root"],
  ];
  return failures.find(([ok]) => !ok)?.[1] ?? "ok";
}

function checkpointOf(page: api.SyncRecords): {
  header: api.SyncRecordHeader;
  checkpoint: api.CheckpointInfo;
} {
  const entry = page.records.find((e) => e.kind === "checkpoint");
  if (entry?.kind !== "checkpoint") {
    throw new Error("no checkpoint in the page");
  }
  return entry;
}

/** Unpadded base64url of `n` zero bytes. */
const zeros = (n: number): string => "A".repeat(Math.ceil((n * 4) / 3));
const h32 = "ff".repeat(32);
const base = { seq: Number.MAX_SAFE_INTEGER, hash: h32 };

function largestPart(): api.EpochPart {
  return {
    epoch: Number.MAX_SAFE_INTEGER,
    member_version: Number.MAX_SAFE_INTEGER,
    base,
    candidate: h32,
    index: 4_294_967_295,
    total: 4_294_967_295,
    data: zeros(MAX_EPOCH_PART_BYTES),
    unique_tags: Array.from({ length: MAX_EPOCH_PART_TAGS }, () => h32),
  };
}

function largestWraps(): api.EpochWraps {
  return {
    epoch: Number.MAX_SAFE_INTEGER,
    member_version: Number.MAX_SAFE_INTEGER,
    base,
    candidate: h32,
    wraps: Array.from({ length: MAX_EPOCH_WRAPS_PER_REQUEST }, () => ({
      epoch: Number.MAX_SAFE_INTEGER,
      recipient_key: h32,
      sender_key: h32,
      sealed: zeros(MAX_WRAP_SEALED_BYTES),
    })),
  };
}

describe("epoch publishing vectors", () => {
  test("part digests and root", () => {
    const digests = vectors.parts.map((v) => partDigest(v.part));
    expect(digests).toStrictEqual(vectors.parts.map((v) => v.digest));
    expect(root("rime/sync/v1/epoch-parts", digests)).toBe(vectors.parts_root);
  });

  test("wrap digests and root (sorted by recipient)", () => {
    expect(vectors.wraps.map((v) => wrapDigest(v.wrap))).toStrictEqual(
      vectors.wraps.map((v) => v.digest),
    );
    const sorted = vectors.wraps
      .map((v) => v.wrap)
      .toSorted((a, b) => a.recipient_key.localeCompare(b.recipient_key));
    expect(
      root(
        "rime/sync/v1/epoch-wraps",
        sorted.map((w) => wrapDigest(w)),
      ),
    ).toBe(vectors.wraps_root);
  });
});

describe("reading a published checkpoint back", () => {
  test("a reader verifies the published checkpoint from the read responses alone", () => {
    const { header, checkpoint } = checkpointOf(vectors.read.page);
    expect(verify(header, checkpoint, vectors.read.parts)).toBe("ok");
    const sorted = vectors.read.wraps.toSorted((a, b) =>
      a.recipient_key.localeCompare(b.recipient_key),
    );
    expect(
      root(
        "rime/sync/v1/epoch-wraps",
        sorted.map((w) => wrapDigest(w)),
      ),
    ).toBe(checkpoint.wraps_root);
  });

  test.each(vectors.read.bad.map((b) => [b.name, b] as const))("refuses: %s", (_name, bad) => {
    const { header, checkpoint } = checkpointOf(vectors.read.page);
    expect(verify(header, checkpoint, bad.parts)).toBe(bad.error);
  });
});

describe("limits", () => {
  test("the limits are the same on both sides", () => {
    expect(vectors.limits).toStrictEqual({
      max_body_bytes: MAX_BODY_BYTES,
      max_epoch_part_bytes: MAX_EPOCH_PART_BYTES,
      max_epoch_part_tags: MAX_EPOCH_PART_TAGS,
      max_epoch_wraps_per_request: MAX_EPOCH_WRAPS_PER_REQUEST,
      max_wrap_sealed_bytes: MAX_WRAP_SEALED_BYTES,
    });
  });

  test("the largest part and wrap batch fit the body limit", () => {
    const part = largestPart();
    const wraps = largestWraps();
    expect(utf8(JSON.stringify(part)).length).toBeLessThanOrEqual(MAX_BODY_BYTES);
    expect(utf8(JSON.stringify(wraps)).length).toBeLessThanOrEqual(MAX_BODY_BYTES);
  });
});

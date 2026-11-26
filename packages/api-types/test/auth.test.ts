// Request-auth vectors (`vectors/request-auth.json`, written by
// `crates/rime-api/tests/auth_vectors.rs`), recomputed here without Rust:
// the signed parts and digest from the request, the header grammar and the
// freshness window. Signatures are verified on the Rust side.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vite-plus/test";

interface Valid {
  name: string;
  origin: string;
  method: string;
  target: string;
  body: string;
  key: string;
  ts: number;
  nonce: string;
  parts: string[];
  digest: string;
  header: string;
}

interface Vectors {
  tag: string;
  max_skew_secs: number;
  valid: Valid[];
  invalid_header: { name: string; header: string }[];
  freshness: { ts: number; now: number; fresh: boolean }[];
}

const path = new URL("../vectors/request-auth.json", import.meta.url);
// eslint-disable-next-line typescript/no-unsafe-type-assertion -- written by rime-api with this shape
const vectors = JSON.parse(readFileSync(path, "utf8")) as Vectors;

const sha256 = (data: Uint8Array): Buffer => createHash("sha256").update(data).digest();
const utf8 = (s: string): Buffer => Buffer.from(s, "utf8");

function tsBytes(ts: number): Buffer {
  const out = Buffer.alloc(8);
  out.writeBigUInt64BE(BigInt(ts));
  return out;
}

function parts(v: Valid): Buffer[] {
  return [
    utf8(v.origin),
    utf8(v.method),
    utf8(v.target),
    sha256(utf8(v.body)),
    tsBytes(v.ts),
    Buffer.from(v.nonce, "hex"),
    Buffer.from(v.key, "hex"),
  ];
}

function taggedHash(tag: string, items: Buffer[]): Buffer {
  const t = sha256(utf8(tag));
  const h = createHash("sha256").update(t).update(t);
  for (const item of items) {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(item.length);
    h.update(len).update(item);
  }
  return h.digest();
}

const header =
  /^Rime-v1 key=([0-9a-f]{64}), ts=(0|[1-9][0-9]{0,19}), nonce=([0-9a-f]{32}), sig=([0-9a-f]{128})$/v;

/** The header grammar, with `ts` within a u64. */
function acceptsHeader(value: string): boolean {
  const m = header.exec(value);
  return m !== null && BigInt(m[2] ?? "0") <= 18_446_744_073_709_551_615n;
}

/** `|ts − now| ≤ max`, both ends included. */
function withinSkew(ts: number, now: number, max: number): boolean {
  const diff = BigInt(ts) - BigInt(now);
  return diff <= BigInt(max) && -diff <= BigInt(max);
}

describe("request auth vectors", () => {
  test.each(vectors.valid.map((v) => [v.name, v] as const))("%s", (_name, v) => {
    expect(parts(v).map((p) => p.toString("hex"))).toStrictEqual(v.parts);
    expect(taggedHash(vectors.tag, parts(v)).toString("hex")).toBe(v.digest);
    expect(acceptsHeader(v.header)).toBe(true);
    const m = header.exec(v.header);
    expect(m?.[1]).toBe(v.key);
    expect(m?.[2]).toBe(String(v.ts));
    expect(m?.[3]).toBe(v.nonce);
  });

  test.each(vectors.invalid_header.map((v) => [v.name, v.header] as const))(
    "refuses header: %s",
    (_name, value) => {
      expect(acceptsHeader(value)).toBe(false);
    },
  );

  test("freshness window is inclusive", () => {
    for (const f of vectors.freshness) {
      expect(withinSkew(f.ts, f.now, vectors.max_skew_secs)).toBe(f.fresh);
    }
  });
});

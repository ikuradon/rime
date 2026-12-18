// t492 (#198 gate t490 P2-1): the anchor a retained-A pairing keeps when only B is received again.
import { expect, test } from "vite-plus/test";
import type { SyncHead } from "@rime/api-types";
import { ApiFailure } from "../api/index.ts";
import { retainedAnchor } from "./retained-anchor.ts";

/** Test anchor bytes: [seq, hash byte]. The fake core reads its head from them, as `TrustAnchor.fromBytes` does. */
function head(seq: number, tag: number): SyncHead {
  return { seq, hash: tag.toString(16).padStart(64, "0") };
}
const freed: number[] = [];
const wasm = {
  TrustAnchor: {
    fromBytes(value: Uint8Array) {
      const [seq, tag] = value;
      if (seq === undefined || tag === undefined) throw new Error("not an anchor");
      return {
        head: head(seq, tag),
        free() {
          freed.push(seq);
        },
      };
    },
  },
};

const p = Uint8Array.of(0, 0);
const h1 = Uint8Array.of(14, 1);

test("a later anchor in B's box replaces the earlier pairing's anchor", () => {
  freed.length = 0;
  expect(retainedAnchor(wasm, p, h1)).toBe(h1);
  expect(freed.toSorted((a, b) => a - b)).toEqual([0, 14]);
});

test("the same position keeps the earlier pairing's anchor", () => {
  expect(retainedAnchor(wasm, h1, Uint8Array.of(14, 1))).toBe(h1);
  expect(retainedAnchor(wasm, p, Uint8Array.of(0, 0))).toBe(p);
});

test("an earlier anchor in B's box keeps the earlier pairing's anchor", () => {
  expect(retainedAnchor(wasm, h1, p)).toBe(h1);
});

test("two anchors at one position with different hashes are refused", () => {
  expect(() => retainedAnchor(wasm, h1, Uint8Array.of(14, 2))).toThrow(
    new ApiFailure("invalid_response"),
  );
});

test("bytes the core cannot open are refused", () => {
  expect(() => retainedAnchor(wasm, p, Uint8Array.of())).toThrow(
    new ApiFailure("invalid_response"),
  );
  expect(() => retainedAnchor(wasm, Uint8Array.of(), h1)).toThrow(
    new ApiFailure("invalid_response"),
  );
});

test("a module that cannot open anchors is refused", () => {
  expect(() => retainedAnchor({ TrustAnchor: {} }, p, h1)).toThrow(
    new ApiFailure("invalid_response"),
  );
});

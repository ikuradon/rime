// t418: the deferred result carries only the device-local tag of a connect secret (docs/ui-sheets.md 4.5).
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import { expect, test } from "vite-plus/test";
import type { Nip46Request } from "../policy/index.ts";
import { connectSecretTag } from "./connect-tag.ts";
import { deferredResult } from "./shared-job.ts";

const connect = (secret: string | null): Nip46Request => ({
  id: "1",
  method: "connect",
  signer: "a".repeat(64),
  secret,
  requestedPermissions: null,
  metadata: null,
});

test("the tag is a labelled SHA-256 of the secret, never the secret itself", () => {
  const tag = connectSecretTag("s3cret");
  expect(tag).toMatch(/^[0-9a-f]{64}$/u);
  expect(tag).toBe(connectSecretTag("s3cret"));
  expect(tag).not.toBe(connectSecretTag("s3cret2"));
  // Not the plain digest of the secret.
  expect(tag).not.toBe(bytesToHex(sha256(utf8ToBytes("s3cret"))));
  expect(tag).not.toContain("s3cret");
});

test("only a deferred connect with a secret carries a tag and its fence", () => {
  expect(deferredResult(connect("s3cret"), 4)).toEqual({
    kind: "deferred",
    fence: 4,
    connectTag: connectSecretTag("s3cret"),
  });
  expect(deferredResult(connect(null), 4)).toEqual({ kind: "deferred" });
  expect(deferredResult({ id: "1", method: "ping" }, 4)).toEqual({ kind: "deferred" });
  expect(deferredResult(undefined, 4)).toEqual({ kind: "deferred" });
});

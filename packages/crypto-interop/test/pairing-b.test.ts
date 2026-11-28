import { readFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import { pairingBFixture } from "../tools/pairing-b-vector.ts";

test("ordinary and B-only boxes agree with the independent OpenSSL vector", () => {
  const path = new URL(
    "../../../crates/rime-core/tests/fixtures/pairing-b-v1.json",
    import.meta.url,
  );
  expect(pairingBFixture()).toEqual(JSON.parse(readFileSync(path, "utf8")));
});

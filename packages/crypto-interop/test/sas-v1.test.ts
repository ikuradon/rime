import { readFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import { sasVector } from "../tools/sas-vector";

test("SAS v1 agrees with the independent OpenSSL vector", () => {
  const fixture = new URL("../../../crates/rime-core/tests/fixtures/sas-v1.json", import.meta.url);
  const { vector, checks } = sasVector();
  expect(vector).toEqual(JSON.parse(readFileSync(fixture, "utf8")));
  expect(checks).toEqual({
    peersMatch: true,
    oddY: true,
    changedOpeningRejected: true,
    swappedRoleRejected: true,
    reflectedMacRejected: true,
    otherAttemptMacRejected: true,
  });
});

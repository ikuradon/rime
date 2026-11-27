import { readFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import { sasFixtures } from "../tools/sas-vector";

test("SAS v1 agrees with the independent OpenSSL vector", () => {
  const path = new URL("../../../crates/rime-core/tests/fixtures/sas-v1.json", import.meta.url);
  const { fixture, checks } = sasFixtures();
  expect(fixture).toEqual(JSON.parse(readFileSync(path, "utf8")));
  expect(checks).toEqual(
    [
      [false, false, false, true],
      [true, true, true, false],
    ].map((oddY) => ({
      peersMatch: true,
      oddY,
      changedOpeningRejected: true,
      otherAttemptMacRejected: true,
    })),
  );
});

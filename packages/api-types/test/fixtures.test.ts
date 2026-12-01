// Drift check between these types and `crates/rime-api` (Rust).
//
// Positive fixtures: every type has a typed example below with every
// optional field filled (`<Type>.json`), types with optional fields also a
// minimal one (`<Type>.minimal.json`), every variant of every union
// (`<Type>.<tag>.json`) and every value of every string enum. Negative
// fixtures (`invalid/`): values the types must refuse; here each one is a
// `@ts-expect-error` example, so the test stops compiling if TypeScript
// starts accepting it. Encoding rules a TS `string` cannot express (hex
// case, canonical base64url) are negative on the Rust side only.
//
// This test checks that the examples equal the files and that no file is
// without an example. `crates/rime-api/tests/fixtures.rs` parses every
// positive file with the Rust types (unknown fields and `null` refused),
// checks that it serializes back unchanged, and checks that every negative
// file is refused. A field that is required on one side and optional on the
// other fails on the minimal form; a field or variant on one side only
// fails on the maximal form or the union files.
//
// `RIME_UPDATE_FIXTURES=1 pnpm --filter @rime/api-types test` rewrites the
// files from the examples (then run `just fix` to format them).
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, test } from "vite-plus/test";

import { invalid } from "./examples/invalid.ts";
import { extra } from "./examples/extra.ts";
import { repairUnions } from "./examples/repair.ts";
import { minimal, single } from "./examples/single.ts";
import { enums, unions } from "./examples/unions.ts";

const dir = new URL("../fixtures/", import.meta.url);
const invalidDir = new URL("invalid/", dir);

/** File name → expected JSON value. */
function expected(): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const [name, value] of Object.entries(single)) {
    out.set(`${name}.json`, value);
  }
  for (const [name, value] of Object.entries(minimal)) {
    out.set(`${name}.minimal.json`, value);
  }
  for (const [name, value] of Object.entries(extra)) {
    out.set(`${name}.json`, value);
  }
  for (const [name, variants] of Object.entries({ ...unions, ...repairUnions })) {
    for (const [tag, value] of Object.entries(variants)) {
      out.set(`${name}.${tag}.json`, value);
    }
  }
  for (const [name, values] of Object.entries(enums)) {
    out.set(`${name}.json`, Object.keys(values).toSorted());
  }
  return out;
}

const examples = expected();
const negatives = new Map(Object.entries(invalid).map(([name, v]) => [`${name}.json`, v]));

if (process.env["RIME_UPDATE_FIXTURES"] === "1") {
  for (const [file, value] of examples) {
    writeFileSync(new URL(file, dir), `${JSON.stringify(value, undefined, 2)}\n`);
  }
  for (const [file, value] of negatives) {
    writeFileSync(new URL(file, invalidDir), `${JSON.stringify(value, undefined, 2)}\n`);
  }
}

const jsonFiles = (at: URL): string[] =>
  readdirSync(at)
    .filter((f) => f.endsWith(".json"))
    .toSorted();

describe("fixtures match the TypeScript types", () => {
  test("every fixture has an example and every example a fixture", () => {
    expect(jsonFiles(dir)).toStrictEqual([...examples.keys()].toSorted());
    expect(jsonFiles(invalidDir)).toStrictEqual([...negatives.keys()].toSorted());
  });

  test.each([...examples])("%s", (file, value) => {
    const fixture: unknown = JSON.parse(readFileSync(new URL(file, dir), "utf8"));
    expect(fixture).toStrictEqual(value);
  });

  test.each([...negatives])("invalid/%s", (file, value) => {
    const fixture: unknown = JSON.parse(readFileSync(new URL(file, invalidDir), "utf8"));
    expect(fixture).toStrictEqual(value);
  });
});

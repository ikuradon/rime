/* oxlint-disable typescript/no-unsafe-type-assertion, eslint/max-lines-per-function -- the boundary is tried with values the types forbid */
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, test } from "vite-plus/test";
import { transact } from "./db.ts";
import { standaloneWriter, Writer } from "./gateway.ts";
import { STORES } from "./schema.ts";
import { freshFactory, tab } from "./test-support.ts";

const root = fileURLToPath(new URL("../../../../../", import.meta.url));
const web = `${root}apps/web/src/lib`;

/** Lints `code` as if it were the file `path`, with the repository's own ESLint config. */
async function lint(path: string, code: string): Promise<string[]> {
  const eslint = new ESLint({ cwd: root });
  const [result] = await eslint.lintText(code, { filePath: `${web}/${path}` });
  return (
    result?.messages.map((message) => `${message.ruleId ?? "parse"}: ${message.message}`) ?? []
  );
}

describe("the write gateway cannot be bypassed", () => {
  test("a pairing flow cannot import standaloneWriter", async () => {
    for (const code of [
      'import { standaloneWriter } from "../storage/index.ts";\nvoid standaloneWriter;',
      'import { standaloneWriter as w } from "../storage/gateway.ts";\nvoid w;',
      'export { standaloneWriter } from "../storage/index.ts";',
      'import * as storage from "../storage/index.ts";\nvoid storage.standaloneWriter;',
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one snippet at a time
      const messages = await lint("pairing/example.ts", code);
      expect(messages.join("\n")).toContain("standaloneWriter");
    }
  });

  test("the listed standalone flows may import it, and nobody else may open a guarded readwrite transaction", async () => {
    expect(
      await lint(
        "ui/registration-flow.ts",
        'import { standaloneWriter } from "../storage/index.ts";\nvoid standaloneWriter;',
      ),
    ).toEqual([]);
    const messages = await lint(
      "ui/registration-flow.ts",
      'import { transactGuarded } from "../storage/db.ts";\nvoid transactGuarded;',
    );
    expect(messages.join("\n")).toContain("transactGuarded");
  });

  test("code in storage/ other than the gateway cannot write an object store directly", async () => {
    for (const verb of ["put", "add", "delete", "clear"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one snippet at a time
      const messages = await lint(
        "storage/example.ts",
        `export function f(tx: IDBTransaction): void { tx.objectStore("shares").${verb}(); }`,
      );
      expect(messages.join("\n")).toContain("write gateway");
    }
    // the gateway itself may
    expect(
      await lint(
        "storage/gateway.ts",
        'export function f(tx: IDBTransaction): void { tx.objectStore("shares").put({}, "k"); }',
      ),
    ).toEqual([]);
  });

  test("a writer cannot be made by hand, and a readwrite transaction needs a free store", async () => {
    const db = tab(freshFactory());
    expect(
      () => new Writer(Symbol("forged") as never, db, { kind: "standalone" } as never),
    ).toThrow(TypeError);
    // @ts-expect-error a guarded store cannot be opened for writing outside the gateway
    const attempt = transact(db, [STORES.deviceKeys], "readwrite", null, () => {});
    await expect(attempt).resolves.toBeNull();
    expect(standaloneWriter(db, "test").kind).toBe("standalone");
  });
});

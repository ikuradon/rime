import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import { createShareStore, listQuarantine, quarantineShare } from "./share-store.ts";
import { freshFactory, must, tab } from "./test-support.ts";

// The real rime-wasm package, built by `just build-wasm`. `just check` runs
// before that build in CI, so without the package these tests are skipped;
// set RIME_REQUIRE_WASM=1 to make a missing package a failure instead.
const PKG = new URL("../../../../../crates/rime-wasm/pkg/", import.meta.url);
const present = existsSync(new URL("rime_wasm.js", PKG));
if (!present && process.env["RIME_REQUIRE_WASM"] === "1") {
  throw new Error("RIME_REQUIRE_WASM=1 but crates/rime-wasm/pkg is missing: run `just build-wasm`");
}

// The only parts of the package this file needs.
interface Share {
  readonly pairId: string;
  readonly publicKey: string;
  export(): Uint8Array;
}
interface Imported {
  share: Share;
  binding: unknown;
}
interface Wasm {
  initSync(module: { module: Uint8Array }): unknown;
  importNsec(
    nsec: string,
    account: string,
    enrollment: string,
    origin: string,
    expiresAt: bigint,
  ): Imported;
  DeviceShare: { open(stored: Uint8Array, purpose: "user" | "signer", groupKey: string): Share };
  storeAndRespond(
    share: Share,
    store: unknown,
    binding: unknown,
    challenge: Uint8Array,
  ): Promise<Uint8Array>;
}

// The NIP-19 example secret.
const NSEC = "nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5";
const ACCOUNT = "01".repeat(32);
const ENROLLMENT = "02".repeat(32);
const ORIGIN = "https://rime.example";
const EXPIRES = 1_790_000_900n;

async function load(): Promise<{ wasm: Wasm; imported: Imported }> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the generated module, typed by the interface above
  const wasm = (await import(new URL("rime_wasm.js", PKG).href)) as Wasm;
  wasm.initSync({ module: readFileSync(new URL("rime_wasm_bg.wasm", PKG)) });
  return { wasm, imported: wasm.importNsec(NSEC, ACCOUNT, ENROLLMENT, ORIGIN, EXPIRES) };
}

describe.skipIf(!present)("with the real rime-wasm package", () => {
  it("a share survives export → IndexedDB → DeviceShare.open", async () => {
    const { wasm, imported } = await load();
    const { share } = imported;
    const store = createShareStore(tab(freshFactory()));
    await store.write(share.pairId, share.export());
    const stored = must(await store.read(share.pairId));
    const reopened = wasm.DeviceShare.open(stored, "user", share.publicKey);
    expect(reopened.pairId).toBe(share.pairId);
    expect(reopened.export()).toEqual(share.export());
  });

  it("a quarantined candidate can still be opened afterwards", async () => {
    const { wasm, imported } = await load();
    const { share } = imported;
    const connection = tab(freshFactory());
    const store = createShareStore(connection);
    await store.write(share.pairId, share.export());
    expect(await quarantineShare(connection, share.pairId, share.export(), "mismatch")).toBe(true);
    expect(await store.read(share.pairId)).toBeNull();
    const entry = must((await listQuarantine(connection))[0]);
    const reopened = wasm.DeviceShare.open(entry.bytes, "user", share.publicKey);
    expect(reopened.pairId).toBe(share.pairId);
  });

  // A valid StorageCheck challenge comes from the server (rime_core::server),
  // which JS cannot build; the challenge → answer round trip is covered on the
  // Rust side with an in-memory store. Here the binding accepts this store's
  // shape, and nothing is written for a malformed challenge.
  it("storeAndRespond rejects a malformed challenge without writing", async () => {
    const { wasm, imported } = await load();
    const store = createShareStore(tab(freshFactory()));
    const answer = wasm.storeAndRespond(
      imported.share,
      store,
      imported.binding,
      new Uint8Array([1, 2, 3]),
    );
    await expect(answer).rejects.toBeDefined();
    expect(await store.read(imported.share.pairId)).toBeNull();
  });
});

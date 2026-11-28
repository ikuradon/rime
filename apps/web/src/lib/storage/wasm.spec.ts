import { describe, expect, it } from "vite-plus/test";

import { duringRegistration } from "./ownership.ts";
import { createShareStore, listQuarantine, quarantineShare } from "./share-store.ts";
import { freshFactory, must, tab } from "./test-support.ts";
import { load, ORIGIN, present } from "./wasm-support.ts";

describe.skipIf(!present)("with the real rime-wasm package", () => {
  it("a share survives export → IndexedDB → DeviceShare.open", async () => {
    const { wasm, imported } = await load();
    const { share } = imported;
    const connection = tab(freshFactory());
    await duringRegistration(connection, { kind: "account", origin: ORIGIN }, (writer) =>
      createShareStore(writer).write(share.pairId, share.export()),
    );
    const stored = must(await createShareStore(connection).read(share.pairId));
    const reopened = wasm.DeviceShare.open(stored, "user", share.publicKey);
    expect(reopened.pairId).toBe(share.pairId);
    expect(reopened.export()).toEqual(share.export());
  });

  it("a quarantined candidate can still be opened afterwards", async () => {
    const { wasm, imported } = await load();
    const { share } = imported;
    const connection = tab(freshFactory());
    const store = createShareStore(connection);
    await duringRegistration(connection, { kind: "account", origin: ORIGIN }, async (writer) => {
      await createShareStore(writer).write(share.pairId, share.export());
      expect(await quarantineShare(writer, share.pairId, share.export(), "mismatch")).toBe(true);
    });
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
    const connection = tab(freshFactory());
    await duringRegistration(connection, { kind: "account", origin: ORIGIN }, async (writer) => {
      const store = createShareStore(writer);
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
});

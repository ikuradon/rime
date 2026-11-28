import { describe, expect, it } from "vite-plus/test";

import { bindDeviceKeyToAccount, saveDeviceKey } from "./device-keys.ts";
import { applyRevocationNotice } from "./revocation.ts";
import { STORES } from "./schema.ts";
import { createShareStore } from "./share-store.ts";
import { freshFactory, hex, rawPut, tab, testWriter } from "./test-support.ts";
import { ACCOUNT, ENROLLMENT, EXPIRES, load, nsecOf, ORIGIN, present } from "./wasm-support.ts";

describe.skipIf(!present)("revocation with the real rime-wasm package", () => {
  // Slot A is labelled A but holds B's valid share: a revocation of A must not
  // delete it, and B's own slot is untouched.
  it("a revocation keeps a slot whose bytes are another valid share, and deletes the real one", async () => {
    const { wasm, imported } = await load();
    const a = imported.share;
    const b = wasm.importNsec(
      nsecOf(new Uint8Array(32).fill(7)),
      ACCOUNT,
      ENROLLMENT,
      ORIGIN,
      EXPIRES,
    ).share;
    expect(b.pairId).not.toBe(a.pairId);
    const connection = tab(freshFactory());
    const key = hex(0x11);
    await saveDeviceKey(testWriter(connection), key, new Uint8Array([1]));
    await bindDeviceKeyToAccount(testWriter(connection), key, ACCOUNT);
    const store = createShareStore(testWriter(connection));
    await store.write(b.pairId, b.export());
    await rawPut(connection, STORES.shares, a.pairId, {
      pairId: a.pairId,
      bytes: b.export(),
      writtenAt: 0,
    });
    const verifyAsA = (pair: string, candidate: Uint8Array): boolean =>
      wasm.DeviceShare.open(candidate, "user", a.publicKey).pairId === pair;
    const notice = {
      account_id: ACCOUNT,
      device_key: key,
      revoked_pairs: [a.pairId],
      revoked_at: 1,
    };
    const outcome = await applyRevocationNotice(testWriter(connection), key, notice, verifyAsA);
    expect(outcome).toEqual({ applied: true, deleted: [], kept: [a.pairId] });
    expect(await store.read(a.pairId)).toEqual(b.export());
    expect(await store.read(b.pairId)).toEqual(b.export());
    // The genuine A slot is deleted.
    await rawPut(connection, STORES.shares, a.pairId, {
      pairId: a.pairId,
      bytes: a.export(),
      writtenAt: 0,
    });
    const again = await applyRevocationNotice(testWriter(connection), key, notice, verifyAsA);
    expect(again).toEqual({ applied: true, deleted: [a.pairId], kept: [] });
    expect(await store.read(a.pairId)).toBeNull();
    expect(await store.read(b.pairId)).toEqual(b.export());
  });
});

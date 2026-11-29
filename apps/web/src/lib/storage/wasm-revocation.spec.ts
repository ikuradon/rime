// oxlint-disable eslint/max-lines-per-function, vitest/no-conditional-in-test -- Keep the WASM fixture and both compare-and-delete passes together.
import { expect, it } from "vite-plus/test";

import { observeCurrentDevice } from "./current-device.ts";
import { bindDeviceKeyToAccount, saveDeviceKey } from "./device-keys.ts";
import { duringRegistration } from "./ownership.ts";
import { applyRevocationNotice } from "./revocation.ts";
import { STORES } from "./schema.ts";
import { createShareStore } from "./share-store.ts";
import { freshFactory, hex, rawPut, tab } from "./test-support.ts";
import { ACCOUNT, ENROLLMENT, EXPIRES, load, nsecOf, ORIGIN, present } from "./wasm-support.ts";

// Slot A is labelled A but holds B's valid share: a revocation of A must not
// delete it, and B's own slot is untouched.
it.skipIf(!present)(
  "a revocation keeps a slot whose bytes are another valid share, and deletes the real one",
  async () => {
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
    await duringRegistration(connection, { kind: "account", origin: ORIGIN }, async (writer) => {
      await saveDeviceKey(writer, key, new Uint8Array([1]));
      await bindDeviceKeyToAccount(writer, key, ACCOUNT);
      await createShareStore(writer).write(b.pairId, b.export());
    });
    const store = createShareStore(connection);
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
    const revoke = async () => {
      const ref = await observeCurrentDevice(connection, ORIGIN, { key, account: ACCOUNT });
      if (ref === undefined) throw new Error("missing current device");
      return applyRevocationNotice(connection, ref, notice, verifyAsA);
    };
    const outcome = await revoke();
    expect(outcome).toEqual({ applied: true, deleted: [], kept: [a.pairId] });
    expect(await store.read(a.pairId)).toEqual(b.export());
    expect(await store.read(b.pairId)).toEqual(b.export());
    // The genuine A slot is deleted.
    await rawPut(connection, STORES.shares, a.pairId, {
      pairId: a.pairId,
      bytes: a.export(),
      writtenAt: 0,
    });
    const again = await revoke();
    expect(again).toEqual({ applied: true, deleted: [a.pairId], kept: [] });
    expect(await store.read(a.pairId)).toBeNull();
    expect(await store.read(b.pairId)).toEqual(b.export());
  },
);

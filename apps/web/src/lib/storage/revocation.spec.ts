/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- 試験の差し替え（fake）と、describe の長さ */
import { describe, expect, it, vi } from "vite-plus/test";
import type { RevocationNotice } from "@rime/api-types";

import { bindDeviceKeyToAccount, saveDeviceKey } from "./device-keys.ts";
import { applyRevocationNotice } from "./revocation.ts";
import { readShare, writeShare } from "./share-store.ts";
import { rawPut, testWriter } from "./test-support.ts";
import { STORES } from "./schema.ts";
import { bytes, freshFactory, hex, tab } from "./test-support.ts";

const key = hex(0x11);
const account = hex(0x22);
const pairA = hex(0xa1);
const pairB = hex(0xa2);
const survivor = hex(0xa3);

async function enrolled(): Promise<ReturnType<typeof tab>> {
  const connection = tab(freshFactory());
  await saveDeviceKey(testWriter(connection), key, bytes(1));
  await bindDeviceKeyToAccount(testWriter(connection), key, account);
  await writeShare(testWriter(connection), pairA, bytes(1));
  await writeShare(testWriter(connection), pairB, bytes(2));
  await writeShare(testWriter(connection), survivor, bytes(3));
  return connection;
}

/** Stands in for the wasm check: everything but the planted bytes(9) verifies. */
const accept = (_pair: string, candidate: Uint8Array): boolean => candidate[0] !== 9;

const tamper = (_pair: string, candidate: Uint8Array): boolean => {
  candidate.fill(9);
  return true;
};

const broken = (): boolean => {
  throw new Error("wasm failed");
};

const notice = (overrides: Partial<RevocationNotice> = {}): RevocationNotice => ({
  account_id: account,
  device_key: key,
  revoked_pairs: [pairA, pairB],
  revoked_at: 1,
  ...overrides,
});

describe("revocation notice: applied", () => {
  it("deletes exactly the listed pairs when the push and notice name this device's key", async () => {
    const connection = await enrolled();
    const outcome = await applyRevocationNotice(testWriter(connection), key, notice(), accept);
    expect(outcome).toEqual({ applied: true, deleted: [pairA, pairB], kept: [] });
    expect(await readShare(connection, pairA)).toBeNull();
    expect(await readShare(connection, pairB)).toBeNull();
    expect(await readShare(connection, survivor)).toEqual(bytes(3));
  });
});

describe("revocation notice: verify input", () => {
  it("gives verify a copy, so it cannot alter the bytes that are then compared", async () => {
    const connection = await enrolled();
    const outcome = await applyRevocationNotice(testWriter(connection), key, notice(), tamper);
    expect(outcome).toEqual({ applied: true, deleted: [pairA, pairB], kept: [] });
  });
});

const also = (write: (tx: IDBTransaction) => void) => ({
  stores: [STORES.permissionLog],
  write,
});
const marker = (tx: IDBTransaction): void => {
  tx.objectStore(STORES.permissionLog).put(true, ["o", account, key, "revoked"]);
};
const boom = (): never => {
  throw new Error("interrupted");
};

describe("revocation notice: extra writes in the same commit", () => {
  it("commits the extra write together with the deletion", async () => {
    const connection = await enrolled();
    await applyRevocationNotice(testWriter(connection), key, notice(), accept, also(marker));
    expect(await readShare(connection, pairA)).toBeNull();
    const idb = await connection.db();
    const found = await new Promise<unknown>((resolve) => {
      const request = idb
        .transaction(STORES.permissionLog)
        .objectStore(STORES.permissionLog)
        .get(["o", account, key, "revoked"]);
      request.addEventListener("success", () => {
        resolve(request.result);
      });
    });
    expect(found).toBe(true);
  });

  it("an extra write that fails rolls the deletion back, and a retry completes", async () => {
    const connection = await enrolled();
    await expect(
      applyRevocationNotice(testWriter(connection), key, notice(), accept, also(boom)),
    ).rejects.toThrow(/interrupted/u);
    expect(await readShare(connection, pairA)).toEqual(bytes(1));
    expect(await readShare(connection, pairB)).toEqual(bytes(2));
    const outcome = await applyRevocationNotice(
      testWriter(connection),
      key,
      notice(),
      accept,
      also(marker),
    );
    expect(outcome).toEqual({ applied: true, deleted: [pairA, pairB], kept: [] });
  });

  it("does not run the extra write when the notice is not applied", async () => {
    const connection = await enrolled();
    const stranger = hex(0x99);
    const spy = vi.fn<(tx: IDBTransaction) => void>();
    await applyRevocationNotice(
      testWriter(connection),
      stranger,
      notice({ device_key: stranger }),
      accept,
      also(spy),
    );
    expect(spy).not.toHaveBeenCalled();
  });
});

describe("revocation notice: ignored", () => {
  it("ignores a push for another key", async () => {
    const connection = await enrolled();
    const stranger = hex(0x99);
    const outcome = await applyRevocationNotice(
      testWriter(connection),
      stranger,
      notice({ device_key: stranger }),
      accept,
    );
    expect(outcome).toEqual({ applied: false, reason: "not-current-device-key" });
    expect(await readShare(connection, pairA)).toEqual(bytes(1));
  });

  it("ignores an old notice after the browser enrolled again with a new key", async () => {
    const connection = await enrolled();
    await saveDeviceKey(testWriter(connection), hex(0x12), bytes(2));
    const fresh = hex(0xb1);
    await writeShare(testWriter(connection), fresh, bytes(4));
    const outcome = await applyRevocationNotice(
      testWriter(connection),
      key,
      notice({ revoked_pairs: [pairA, fresh] }),
      accept,
    );
    expect(outcome).toEqual({ applied: false, reason: "not-current-device-key" });
    expect(await readShare(connection, pairA)).toEqual(bytes(1));
    expect(await readShare(connection, fresh)).toEqual(bytes(4));
  });

  it("ignores a notice whose key or account differs from the push or this device", async () => {
    const connection = await enrolled();
    expect(
      await applyRevocationNotice(
        testWriter(connection),
        key,
        notice({ device_key: hex(0x99) }),
        accept,
      ),
    ).toEqual({
      applied: false,
      reason: "not-current-device-key",
    });
    expect(
      await applyRevocationNotice(
        testWriter(connection),
        key,
        notice({ account_id: hex(0x98) }),
        accept,
      ),
    ).toEqual({
      applied: false,
      reason: "notice-mismatch",
    });
    expect(await readShare(connection, pairA)).toEqual(bytes(1));
  });
});

describe("revocation notice: repeats and empty state", () => {
  it("applies the same notice twice without error", async () => {
    const connection = await enrolled();
    await applyRevocationNotice(testWriter(connection), key, notice(), accept);
    expect(
      (await applyRevocationNotice(testWriter(connection), key, notice(), accept)).applied,
    ).toBe(true);
    expect(await readShare(connection, survivor)).toEqual(bytes(3));
  });

  it("does nothing before this browser has a device key", async () => {
    const connection = tab(freshFactory());
    expect(await applyRevocationNotice(testWriter(connection), key, notice(), accept)).toEqual({
      applied: false,
      reason: "not-current-device-key",
    });
  });
});

describe("revocation notice: compare-and-delete", () => {
  it("keeps a listed slot whose row is another pair's share, and deletes the rest", async () => {
    const connection = await enrolled();
    await rawPut(connection, STORES.shares, pairA, {
      pairId: hex(0xee),
      bytes: bytes(9),
      writtenAt: 0,
    });
    const outcome = await applyRevocationNotice(testWriter(connection), key, notice(), accept);
    expect(outcome).toEqual({ applied: true, deleted: [pairB], kept: [pairA] });
    expect(await readShare(connection, pairA)).toEqual(bytes(9));
    expect(await readShare(connection, pairB)).toBeNull();
  });

  it("keeps a row that is not a share record at all", async () => {
    const connection = await enrolled();
    await rawPut(connection, STORES.shares, pairA, "garbage");
    const outcome = await applyRevocationNotice(testWriter(connection), key, notice(), accept);
    expect(outcome).toEqual({ applied: true, deleted: [pairB], kept: [pairA] });
  });
});

describe("revocation notice: verified bytes", () => {
  it("keeps a slot whose label matches but whose bytes do not verify as that pair", async () => {
    const connection = await enrolled();
    await rawPut(connection, STORES.shares, pairA, {
      pairId: pairA,
      bytes: bytes(9),
      writtenAt: 0,
    });
    const outcome = await applyRevocationNotice(testWriter(connection), key, notice(), accept);
    expect(outcome).toEqual({ applied: true, deleted: [pairB], kept: [pairA] });
    expect(await readShare(connection, pairA)).toEqual(bytes(9));
  });

  it("keeps a slot that changed after it was verified", async () => {
    const connection = await enrolled();
    const swapAfterVerify = async (): Promise<boolean> => {
      await rawPut(connection, STORES.shares, pairA, {
        pairId: pairA,
        bytes: bytes(7),
        writtenAt: 0,
      });
      return true;
    };
    const only = notice({ revoked_pairs: [pairA] });
    const outcome = await applyRevocationNotice(testWriter(connection), key, only, swapAfterVerify);
    expect(outcome).toEqual({ applied: true, deleted: [], kept: [pairA] });
    expect(await readShare(connection, pairA)).toEqual(bytes(7));
  });

  it("deletes nothing when the verifier throws", async () => {
    const connection = await enrolled();
    const outcome = await applyRevocationNotice(testWriter(connection), key, notice(), broken);
    expect(outcome).toEqual({ applied: true, deleted: [], kept: [pairA, pairB] });
  });
});

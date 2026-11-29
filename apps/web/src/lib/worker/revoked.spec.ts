import { seedShare } from "../storage/test-support.ts";
import { seedAccount } from "../storage/test-support.ts";
import { seedDevice } from "../storage/test-support.ts";
/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- 試験の差し替え（fake）と、describe の長さ */
import { describe, expect, it, vi } from "vite-plus/test";
import type { RevocationNotice } from "@rime/api-types";
import type { ApiClient } from "../api/index.ts";
import { readShare } from "../storage/share-store.ts";
import { STORES } from "../storage/schema.ts";
import { rawCommit, rawDb, bytes, freshFactory, hex, tab } from "../storage/test-support.ts";
import { observeCurrentDevice, type PairingIdentity } from "../storage/index.ts";
import { handleRevoked, type RevokedEnv } from "./revoked.ts";

const key = hex(0x11);
const account = hex(0x22);
const userPair = hex(0xa1);
const signerPair = hex(0xa2);
const other = hex(0xa3);

const identity: PairingIdentity = {
  accountId: account,
  senderKey: hex(0x33),
  anchor: bytes(1),
  user: { enrollmentId: hex(0x41), pairId: userPair, groupKey: hex(0x51) },
  signer: { enrollmentId: hex(0x42), pairId: signerPair, groupKey: hex(0x52) },
};

async function env(notice: Partial<RevocationNotice> = {}) {
  const db = tab(freshFactory());
  await seedDevice(db, key, bytes(1));
  await seedAccount(db, key, account);
  await seedShare(db, userPair, bytes(1));
  await seedShare(db, signerPair, bytes(2));
  await seedShare(db, other, bytes(3));
  const request = vi.fn<(method: string, path: string) => Promise<unknown>>(() =>
    Promise.resolve({
      account_id: account,
      device_key: key,
      revoked_at: 1,
      revoked_pairs: [userPair, signerPair],
      ...notice,
    }),
  );
  const opened: { purpose: string; groupKey: string; copy: Uint8Array }[] = [];
  const current = await observeCurrentDevice(db, "https://rime.example", { key, account });
  if (current === undefined) throw new Error("missing fixture device");
  const value: RevokedEnv = {
    db,
    origin: "https://rime.example",
    deviceKey: key,
    identity,
    current,
    api: { origin: "https://rime.example", request } as unknown as ApiClient,
    wasm: {
      DeviceShare: {
        open: (copy: Uint8Array, purpose: string, groupKey: string) => {
          opened.push({ purpose, groupKey, copy });
          return {
            pairId: purpose === "user" ? userPair : signerPair,
            free: () => {},
          };
        },
      },
    } as unknown as RevokedEnv["wasm"],
  };
  return { value, db, request, opened };
}

const message = { type: "revoked", account_id: account, device_key: key } as const;

const origin = "https://rime.example";

/** この端末の権限ログの墓標が立っているか（取引の外から読む）。 */
async function tombstoned(db: ReturnType<typeof tab>): Promise<boolean> {
  const idb = await rawDb(db);
  return new Promise((resolve, reject) => {
    const request = idb
      .transaction(STORES.permissionLog)
      .objectStore(STORES.permissionLog)
      .get([origin, account, key, "revoked"]);
    request.addEventListener("success", () => {
      resolve(request.result === true);
    });
    request.addEventListener("error", () => {
      reject(request.error ?? new Error("read failed"));
    });
  });
}

describe("revoked push", () => {
  it("clears the revoked device's mailbox in the share and permission log transaction", async () => {
    const e = await env();
    const otherKey = hex(0x77);
    const entry = ["shared", account, key, hex(0x66)];
    const otherEntry = ["shared", account, otherKey, hex(0x66)];
    await rawCommit(e.db, [STORES.approvalMailbox], (tx) => {
      const store = tx.objectStore(STORES.approvalMailbox);
      store.put("revoked device", entry);
      store.put("other device", otherEntry);
    });
    const idb = await rawDb(e.db);
    const transactions = vi.spyOn(idb, "transaction");
    await expect(handleRevoked(e.value, message)).resolves.toBe("handled");
    const writes = transactions.mock.calls.filter(([, mode]) => mode === "readwrite");
    expect(writes.map(([stores]) => stores)).toEqual([
      expect.arrayContaining([STORES.approvalMailbox, STORES.permissionLog, STORES.shares]),
    ]);
    const request = idb
      .transaction(STORES.approvalMailbox)
      .objectStore(STORES.approvalMailbox)
      .getAll();
    const rows = await new Promise<unknown>((resolve) => {
      request.onsuccess = () => {
        resolve(request.result);
      };
    });
    expect(rows).toEqual(["other device"]);
  });

  it("looks up the notice, deletes only the listed verified slots and forgets the log", async () => {
    const e = await env();
    await expect(handleRevoked(e.value, message)).resolves.toBe("handled");
    expect(e.request).toHaveBeenCalledWith("GET", "/v1/devices/self/revocation");
    expect(await readShare(e.db, userPair)).toBeNull();
    expect(await readShare(e.db, signerPair)).toBeNull();
    expect(await readShare(e.db, other)).toEqual(bytes(3));
    // 持ち分の削除と同じ取引で、権限ログの墓標が立つ。
    expect(await tombstoned(e.db)).toBe(true);
    // 開くときに使う組の用途と群の鍵は、手元の identity のもの。
    expect(
      e.opened
        .map(({ purpose, groupKey }) => [purpose, groupKey])
        .toSorted((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ["signer", hex(0x52)],
      ["user", hex(0x51)],
    ]);
  });

  it("ignores a push for another key without any lookup", async () => {
    const e = await env();
    await expect(handleRevoked(e.value, { ...message, device_key: hex(0x99) })).resolves.toBe(
      "ignored",
    );
    expect(e.request).not.toHaveBeenCalled();
    expect(await readShare(e.db, userPair)).toEqual(bytes(1));
    expect(await tombstoned(e.db)).toBe(false);
  });

  it("ignores a push when the browser has enrolled with a newer key since", async () => {
    const e = await env();
    await seedDevice(e.db, hex(0x12), bytes(2));
    await expect(handleRevoked(e.value, message)).resolves.toBe("ignored");
    expect(e.request).not.toHaveBeenCalled();
    expect(await readShare(e.db, userPair)).toEqual(bytes(1));
  });

  it("deletes nothing when the notice names another device or account", async () => {
    const wrongKey = await env({ device_key: hex(0x77) });
    await expect(handleRevoked(wrongKey.value, message)).resolves.toBe("ignored");
    expect(await readShare(wrongKey.db, userPair)).toEqual(bytes(1));
    const wrongAccount = await env({ account_id: hex(0x78) });
    await expect(handleRevoked(wrongAccount.value, message)).resolves.toBe("ignored");
    expect(await readShare(wrongAccount.db, userPair)).toEqual(bytes(1));
  });

  it("does not delete a slot that is not one of this device's pairs", async () => {
    const e = await env({ revoked_pairs: [other] });
    await expect(handleRevoked(e.value, message)).resolves.toBe("handled");
    expect(await readShare(e.db, other)).toEqual(bytes(3));
  });

  it("rejects a malformed notice", async () => {
    const e = await env({ revoked_pairs: "x" as unknown as string[] });
    await expect(handleRevoked(e.value, message)).rejects.toThrow(/invalid_response|ApiFailure/u);
    expect(await readShare(e.db, userPair)).toEqual(bytes(1));
  });
});

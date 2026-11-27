/* oxlint-disable eslint/max-lines-per-function, typescript/no-unsafe-type-assertion -- 試験の差し替え（fake）と、describe の長さ */
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { RevocationNotice } from "@rime/api-types";
import type { ApiClient } from "../api/index.ts";
import { bindDeviceKeyToAccount, saveDeviceKey } from "../storage/device-keys.ts";
import { readShare, writeShare } from "../storage/share-store.ts";
import { bytes, freshFactory, hex, tab } from "../storage/test-support.ts";
import type { PairingIdentity } from "../storage/index.ts";
import { handleRevoked, type RevokedEnv } from "./revoked.ts";

const forgotten = vi.hoisted(() => vi.fn<(scope: unknown) => Promise<void>>());
vi.mock("../sync/index.ts", () => ({
  forgetPermissionLog: (scope: unknown) => forgotten(scope),
}));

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
  await saveDeviceKey(db, key, bytes(1));
  await bindDeviceKeyToAccount(db, key, account);
  await writeShare(db, userPair, bytes(1));
  await writeShare(db, signerPair, bytes(2));
  await writeShare(db, other, bytes(3));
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
  const value: RevokedEnv = {
    db,
    origin: "https://rime.example",
    deviceKey: key,
    identity,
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

beforeEach(() => {
  forgotten.mockReset().mockResolvedValue();
});

describe("revoked push", () => {
  it("looks up the notice, deletes only the listed verified slots and forgets the log", async () => {
    const e = await env();
    await expect(handleRevoked(e.value, message)).resolves.toBe("handled");
    expect(e.request).toHaveBeenCalledWith("GET", "/v1/devices/self/revocation");
    expect(await readShare(e.db, userPair)).toBeNull();
    expect(await readShare(e.db, signerPair)).toBeNull();
    expect(await readShare(e.db, other)).toEqual(bytes(3));
    expect(forgotten).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: account, deviceKey: key }),
    );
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

  it("forgets the log before deleting shares, so an interruption leaves nothing that cannot be retried", async () => {
    const e = await env();
    let sharesAtForget: unknown[] = [];
    forgotten.mockImplementationOnce(async () => {
      sharesAtForget = [await readShare(e.db, userPair), await readShare(e.db, signerPair)];
    });
    await handleRevoked(e.value, message);
    // 権限ログを消す時点では、持ち分はまだある。
    expect(sharesAtForget).toEqual([bytes(1), bytes(2)]);
    expect(await readShare(e.db, userPair)).toBeNull();
  });

  it("when the log cannot be forgotten, the shares are kept and a retry completes both", async () => {
    const e = await env();
    forgotten.mockRejectedValueOnce(new Error("quota"));
    await expect(handleRevoked(e.value, message)).rejects.toThrow(/quota/u);
    expect(await readShare(e.db, userPair)).toEqual(bytes(1));
    await expect(handleRevoked(e.value, message)).resolves.toBe("handled");
    expect(await readShare(e.db, userPair)).toBeNull();
    expect(forgotten).toHaveBeenCalledTimes(2);
  });

  it("ignores a push for another key without any lookup", async () => {
    const e = await env();
    await expect(handleRevoked(e.value, { ...message, device_key: hex(0x99) })).resolves.toBe(
      "ignored",
    );
    expect(e.request).not.toHaveBeenCalled();
    expect(await readShare(e.db, userPair)).toEqual(bytes(1));
    expect(forgotten).not.toHaveBeenCalled();
  });

  it("ignores a push when the browser has enrolled with a newer key since", async () => {
    const e = await env();
    await saveDeviceKey(e.db, hex(0x12), bytes(2));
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
    expect(forgotten).not.toHaveBeenCalled();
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

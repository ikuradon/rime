/* oxlint-disable typescript/no-unsafe-type-assertion -- 試験の差し替え（fake） */
import { describe, expect, it, vi } from "vite-plus/test";
import type { DeviceList } from "@rime/api-types";
import type { AccountWasm } from "../account/wasm.ts";
import type { ApiClient } from "../api/index.ts";
import { listKnownShares, STORES } from "../storage/index.ts";
import {
  freshFactory,
  hex,
  rawCommit,
  rawPut,
  snapshotStorage,
  tab,
  withPatchedStore,
} from "../storage/test-support.ts";
import { seedCurrentAccount } from "../storage/test-job-support.ts";
import { refreshDeviceList } from "./devices.ts";

const account = hex(0x22);
const self = hex(0x11);
const share = (byte: number): string => `02${hex(byte)}`;

function list(
  overrides: Partial<DeviceList> = {},
  state = "active",
  userPairState = "active",
): DeviceList {
  return {
    account_id: account,
    user_key: hex(0x51),
    signer_key: hex(0x52),
    devices: [
      {
        device_key: self,
        name: "this browser",
        kind: "browser",
        state,
        created_at: 0,
        pairs: [
          { pair_id: hex(0xa1), purpose: "user", state: userPairState, device_share: share(0x61) },
          { pair_id: hex(0xa2), purpose: "signer", state: "active", device_share: share(0x62) },
        ],
      },
    ],
    ...overrides,
  } as DeviceList;
}

async function env(reply: unknown) {
  const db = tab(freshFactory());
  await seedCurrentAccount(db, self, account);
  const request = vi.fn<(method: string, path: string) => Promise<unknown>>(() =>
    Promise.resolve(reply),
  );
  return {
    db,
    request,
    value: {
      api: { request, origin: "https://rime.example" } as unknown as ApiClient,
      db,
      accountId: account,
      deviceKey: self,
    },
  };
}

describe("devices_changed: refresh of the device list", () => {
  it("fetches GET /v1/devices (authenticated) and records the shares it sees", async () => {
    const e = await env(list());
    await refreshDeviceList(e.value);
    expect(e.request).toHaveBeenCalledWith("GET", "/v1/devices");
    expect(await listKnownShares(e.db, account)).toEqual([share(0x61), share(0x62)]);
  });

  it("records nothing for another account or when this device is not active", async () => {
    const other = await env(list({ account_id: hex(0x23) }));
    await refreshDeviceList(other.value);
    expect(await listKnownShares(other.db, account)).toEqual([]);
    const inactive = await env(list({}, "revoked"));
    await refreshDeviceList(inactive.value);
    expect(await listKnownShares(inactive.db, account)).toEqual([]);
  });

  it("rejects a malformed reply and a list in which a known share vanished", async () => {
    await expect(refreshDeviceList((await env({ nope: 1 })).value)).rejects.toThrow(
      /invalid_response/u,
    );
    const e = await env(list());
    await refreshDeviceList(e.value);
    e.request.mockResolvedValueOnce(
      list({
        devices: list().devices.map((device) => Object.assign(device, { pairs: [] })),
      }),
    );
    await expect(refreshDeviceList(e.value)).rejects.toThrow(/invalid_response|ApiFailure/u);
  });
});

it("reports a pair tombstone write failure and still records the authenticated roster", async () => {
  const e = await env(list({}, "active", "revoked"));
  const report = vi.fn<(where: string, error: unknown) => void>();
  const open = vi.fn<() => never>();
  const wasm = { DeviceShare: { open } } as Pick<AccountWasm, "DeviceShare">;
  try {
    await withPatchedStore(
      "put",
      () => {
        throw new DOMException("test failure", "QuotaExceededError");
      },
      async () => {
        await refreshDeviceList({ ...e.value, wasm, report });
      },
    );
    expect(e.request).toHaveBeenCalledExactlyOnceWith("GET", "/v1/devices");
    expect(report).toHaveBeenCalledExactlyOnceWith("devices.revoked-pairs", expect.any(Error));
    expect(open).not.toHaveBeenCalled();
    expect(await listKnownShares(e.db, account)).toEqual([share(0x61), share(0x62)]);
  } finally {
    e.db.close();
  }
});

it.each(["a newer current revision", "a newer known share"] as const)(
  "rejects an in-flight device list after %s",
  async (change) => {
    const e = await env(list());
    const reply = Promise.withResolvers<DeviceList>();
    e.request.mockReturnValueOnce(reply.promise);
    const refreshing = refreshDeviceList(e.value);
    await vi.waitFor(() => {
      expect(e.request).toHaveBeenCalledOnce();
    });
    const changes = {
      "a newer current revision": () =>
        rawPut(e.db, STORES.meta, "current-device-revision", { v: 5, revision: 1 }),
      "a newer known share": () =>
        rawCommit(e.db, [STORES.knownShares], (tx) => {
          tx.objectStore(STORES.knownShares).put({
            accountId: account,
            verifyingShare: share(0x64),
            recordedAt: 1,
          });
        }),
    };
    await changes[change]();
    const before = await snapshotStorage(e.db);
    reply.resolve(list());
    await expect(refreshing).rejects.toThrow(/invalid_response|ApiFailure/u);
    expect(await snapshotStorage(e.db)).toEqual(before);
    e.db.close();
  },
);

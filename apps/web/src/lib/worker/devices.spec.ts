/* oxlint-disable typescript/no-unsafe-type-assertion -- 試験の差し替え（fake） */
import { describe, expect, it, vi } from "vite-plus/test";
import type { DeviceList } from "@rime/api-types";
import type { ApiClient } from "../api/index.ts";
import { listKnownShares } from "../storage/index.ts";
import { freshFactory, hex, tab } from "../storage/test-support.ts";
import { refreshDeviceList } from "./devices.ts";

const account = hex(0x22);
const self = hex(0x11);
const share = (byte: number): string => `02${hex(byte)}`;

function list(overrides: Partial<DeviceList> = {}, state = "active"): DeviceList {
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
          { pair_id: hex(0xa1), purpose: "user", state: "active", device_share: share(0x61) },
          { pair_id: hex(0xa2), purpose: "signer", state: "active", device_share: share(0x62) },
        ],
      },
    ],
    ...overrides,
  } as DeviceList;
}

function env(reply: unknown) {
  const db = tab(freshFactory());
  const request = vi.fn<(method: string, path: string) => Promise<unknown>>(() =>
    Promise.resolve(reply),
  );
  return {
    db,
    request,
    value: { api: { request } as unknown as ApiClient, db, accountId: account, deviceKey: self },
  };
}

describe("devices_changed: refresh of the device list", () => {
  it("fetches GET /v1/devices (authenticated) and records the shares it sees", async () => {
    const e = env(list());
    await refreshDeviceList(e.value);
    expect(e.request).toHaveBeenCalledWith("GET", "/v1/devices");
    expect(await listKnownShares(e.db, account)).toEqual([share(0x61), share(0x62)]);
  });

  it("records nothing for another account or when this device is not active", async () => {
    const other = env(list({ account_id: hex(0x23) }));
    await refreshDeviceList(other.value);
    expect(await listKnownShares(other.db, account)).toEqual([]);
    const inactive = env(list({}, "revoked"));
    await refreshDeviceList(inactive.value);
    expect(await listKnownShares(inactive.db, account)).toEqual([]);
  });

  it("rejects a malformed reply and a list in which a known share vanished", async () => {
    await expect(refreshDeviceList(env({ nope: 1 }).value)).rejects.toThrow(/invalid_response/u);
    const e = env(list());
    await refreshDeviceList(e.value);
    e.request.mockResolvedValueOnce(
      list({
        devices: list().devices.map((device) => Object.assign(device, { pairs: [] })),
      }),
    );
    await expect(refreshDeviceList(e.value)).rejects.toThrow(/invalid_response|ApiFailure/u);
  });
});

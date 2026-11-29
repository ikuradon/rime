import type { DeviceList, KeyPurpose } from "@rime/api-types";
import type { ApiClient } from "../api/index.ts";
import {
  recordKnownShares,
  requestPersistentStorage,
  type DbSource,
  type CurrentDeviceRef,
  type PersistentStorage,
} from "../storage/index.ts";
import { invalidReply } from "./protocol.ts";
import { checked, isDeviceList } from "./responses.ts";

export async function accountReady(
  api: ApiClient,
  account: string,
  storage?: PersistentStorage,
): Promise<boolean> {
  const list = await devices(api);
  if (
    list.account_id !== account ||
    !list.devices.some(
      (device) => device.device_key === api.signer?.publicKey && device.state === "active",
    )
  ) {
    invalidReply();
  }
  return requestPersistentStorage(storage);
}

export async function devices(api: ApiClient): Promise<DeviceList> {
  return checked(await api.request("GET", "/v1/devices"), isDeviceList);
}

export async function knownSharesForReshare(
  db: DbSource,
  list: DeviceList,
  accountId: string,
  purpose: KeyPurpose,
  current?: CurrentDeviceRef,
): Promise<string[]> {
  if (list.account_id !== accountId) invalidReply();
  const pairs = list.devices.flatMap((device) =>
    device.pairs.filter((pair) => pair.state !== "pending"),
  );
  const observed = new Set(pairs.map((pair) => pair.device_share));
  if (!(await recordKnownShares(db, accountId, observed, current))) invalidReply();
  return pairs.filter((pair) => pair.purpose === purpose).map((pair) => pair.device_share);
}

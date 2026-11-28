import type { DeviceList, RevokeDeviceResponse } from "@rime/api-types";
import type { ApiClient } from "../api/index.ts";
import {
  applyRevocationNotice,
  standaloneWriter,
  type DbSource,
  type RevocationOutcome,
} from "../storage/index.ts";
import { checked, isNotice, isRevoke } from "./responses.ts";
import { wasmCall, type AccountWasm } from "./wasm.ts";

export async function revokeDevice(
  api: ApiClient,
  deviceKey: string,
): Promise<RevokeDeviceResponse> {
  return checked(await api.request("POST", `/v1/devices/${deviceKey}/revoke`, {}), isRevoke);
}

export function cancelRevocation(api: ApiClient, deviceKey: string): Promise<void> {
  return api.request("POST", `/v1/devices/${deviceKey}/revoke/cancel`, {});
}

/** Call with the known device list, after an authenticated revocation lookup. */
export async function applyOwnRevocation(
  wasm: AccountWasm,
  source: DbSource,
  api: ApiClient,
  known: DeviceList,
): Promise<RevocationOutcome> {
  const notice = checked(await api.request("GET", "/v1/devices/self/revocation"), isNotice);
  const pairs = known.devices.find((device) => device.device_key === api.signer?.publicKey)?.pairs;
  return applyRevocationNotice(
    standaloneWriter(source, "revocation"),
    api.signer?.publicKey ?? notice.device_key,
    notice,
    (id, bytes) => {
      if (known.account_id !== notice.account_id || notice.device_key !== api.signer?.publicKey)
        return false;
      const pair = pairs?.find((entry) => entry.pair_id === id);
      if (!pair) return false;
      const groupKey = pair.purpose === "user" ? known.user_key : known.signer_key;
      const share = wasmCall(
        () => wasm.DeviceShare.open(bytes, pair.purpose, groupKey),
        "storage_failed",
      );
      try {
        return share.pairId === id && share.verifyingShare() === pair.device_share;
      } finally {
        share.free();
      }
    },
  );
}

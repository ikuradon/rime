import type { DeviceList, RevokeDeviceResponse } from "@rime/api-types";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import {
  applyRevocationNotice,
  applyRevokedPairs,
  loadPairingIdentity,
  observeCurrentDevice,
  type CurrentDeviceRef,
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
  const key = api.signer?.publicKey;
  const ref =
    key === undefined ? undefined : await observeCurrentDevice(source, api.origin, { key });
  if (ref === undefined) return { applied: false, reason: "not-current-device-key" };
  return confirmOwnRevocation(wasm, source, api, ref, known);
}

/** Signed by the saved key, including before either share has been saved locally. */
export async function confirmOwnRevocation(
  wasm: Pick<AccountWasm, "DeviceShare">,
  source: DbSource,
  api: ApiClient,
  ref: CurrentDeviceRef,
  known?: DeviceList,
): Promise<RevocationOutcome> {
  if (api.signer?.publicKey !== ref.key || api.origin !== ref.origin)
    return { applied: false, reason: "notice-mismatch" };
  const identity = await loadPairingIdentity(source, ref.origin, ref.key);
  const notice = checked(await api.request("GET", "/v1/devices/self/revocation"), isNotice);
  if (
    (known && known.account_id !== notice.account_id) ||
    (identity && identity.accountId !== notice.account_id)
  )
    return { applied: false, reason: "notice-mismatch" };
  const pairs = known?.devices.find((device) => device.device_key === ref.key)?.pairs;
  return applyRevocationNotice(source, ref, notice, (id, bytes) => {
    const pair = pairs?.find((entry) => entry.pair_id === id);
    const pin =
      identity?.user.pairId === id
        ? { purpose: "user", key: identity.user.groupKey }
        : identity?.signer.pairId === id
          ? { purpose: "signer", key: identity.signer.groupKey }
          : undefined;
    const target =
      pair !== undefined && known !== undefined
        ? {
            purpose: pair.purpose,
            key: pair.purpose === "user" ? known.user_key : known.signer_key,
          }
        : pin;
    if (target === undefined || (target.purpose !== "user" && target.purpose !== "signer"))
      return false;
    const { purpose } = target;
    const share = wasmCall(
      () => wasm.DeviceShare.open(bytes, purpose, target.key),
      "storage_failed",
    );
    try {
      return (
        share.pairId === id && (pair === undefined || share.verifyingShare() === pair.device_share)
      );
    } finally {
      share.free();
    }
  });
}

export function unavailableRevocation(error: unknown): boolean {
  return (
    error instanceof ApiFailure && ["forbidden", "unauthorized", "not_found"].includes(error.code)
  );
}

export async function checkOwnRevocation(
  wasm: Pick<AccountWasm, "DeviceShare">,
  db: DbSource,
  api: ApiClient,
  ref: CurrentDeviceRef,
): Promise<boolean> {
  if (!ref.reserved && ref.account === undefined && ref.revokedAccount === undefined) return false;
  try {
    const result = await confirmOwnRevocation(wasm, db, api, ref);
    if (result.applied || result.reason !== "not-current-device-key") return result.applied;
    const next = await observeCurrentDevice(db, ref.origin, { key: ref.key });
    if (
      next === undefined ||
      next.revision === ref.revision ||
      (ref.account !== undefined && ref.account !== next.account)
    )
      return false;
    return (await confirmOwnRevocation(wasm, db, api, next)).applied;
  } catch (error) {
    if (unavailableRevocation(error)) return false;
    throw error;
  }
}

export async function confirmRevokedPairs(
  wasm: Pick<AccountWasm, "DeviceShare">,
  db: DbSource,
  ref: CurrentDeviceRef,
  list: DeviceList,
): Promise<void> {
  if (ref.account !== list.account_id) return;
  const pairs =
    list.devices
      .find((device) => device.device_key === ref.key)
      ?.pairs.filter((pair) => pair.state === "revoked") ?? [];
  if (pairs.length === 0) return;
  await applyRevokedPairs(
    db,
    ref,
    pairs.map((pair) => pair.pair_id),
    (id, bytes) => {
      const pair = pairs.find((candidate) => candidate.pair_id === id);
      if (pair === undefined) return false;
      const groupKey = pair.purpose === "user" ? list.user_key : list.signer_key;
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

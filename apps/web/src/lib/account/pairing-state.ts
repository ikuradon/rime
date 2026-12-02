import type { PendingEnrollments } from "@rime/api-types";
import { ApiFailure, DurableRequests, opId, type ApiClient } from "../api/index.ts";
import {
  clearPairingIdentity,
  loadPairingIdentity,
  loadCurrentDeviceKey,
  readShare,
  type DbSource,
  type PairingIdentity,
} from "../storage/index.ts";
import { cancelEnrollment, type ActivePair } from "./initial.ts";
import { devices } from "./devices.ts";
import { messages } from "./protocol.ts";
import { checked, isPendingList, isReply } from "./responses.ts";
import { wasmCall, type AccountWasm, type DeviceKey } from "./wasm.ts";

export async function verifyStoredUser(
  wasm: AccountWasm,
  db: DbSource,
  pair: ActivePair,
): Promise<void> {
  const bytes = await readShare(db, pair.pairId);
  if (!bytes) throw new ApiFailure("storage_failed");
  try {
    const share = wasmCall(
      () => wasm.DeviceShare.open(bytes, "user", pair.groupKey),
      "storage_failed",
    );
    try {
      if (share.pairId !== pair.pairId) throw new ApiFailure("storage_failed");
    } finally {
      share.free();
    }
  } finally {
    bytes.fill(0);
  }
}

export async function openCurrentDevice(wasm: AccountWasm, db: DbSource): Promise<DeviceKey> {
  const stored = await loadCurrentDeviceKey(db);
  if (!stored) throw new ApiFailure("storage_failed");
  try {
    const key = wasmCall(() => wasm.DeviceKey.open(stored.bytes), "storage_failed");
    if (key.publicKey === stored.publicKey) return key;
    key.free();
    throw new ApiFailure("storage_failed");
  } finally {
    stored.bytes.fill(0);
  }
}

export async function pendingEnrollments(api: ApiClient): Promise<PendingEnrollments> {
  return checked(await api.request("GET", "/v1/devices/self/enrollments"), isPendingList);
}

function ignoreUnavailableEnrollment(error: unknown): null {
  if (error instanceof ApiFailure && ["enrollment_closed", "not_found"].includes(error.code))
    return null;
  throw error;
}

async function probeUser(requests: DurableRequests, pin: PairingIdentity): Promise<boolean> {
  const op = opId();
  const target = messages(pin.user.enrollmentId);
  try {
    const reply = checked(
      await requests.post(op, target, () => ({
        step: "storage_challenge",
        op_id: op,
      })),
      isReply,
    );
    if (reply.step === "storage_challenge") return false;
    if (reply.step === "active" && reply.pair_id === pin.user.pairId) return true;
    throw new ApiFailure("invalid_response");
  } catch (error) {
    ignoreUnavailableEnrollment(error);
    return false;
  } finally {
    await requests.complete(op);
  }
}

export async function restartPairingState(
  wasm: AccountWasm,
  db: DbSource,
  api: ApiClient,
  key: DeviceKey,
  keepIdentity = false,
): Promise<{ status: "active" } | { status: "pairing"; pin: PairingIdentity | undefined }> {
  const list = await devices(api).catch((error: unknown) => {
    if (error instanceof ApiFailure && ["forbidden", "unauthorized"].includes(error.code))
      return null;
    throw error;
  });
  if (
    list?.devices.some(
      (device) => device.device_key === key.publicKey && device.state === "active",
    ) === true
  ) {
    if (!keepIdentity) await clearPairingIdentity(db, api.origin, key.publicKey);
    return { status: "active" };
  }
  const pin = await loadPairingIdentity(db, api.origin, key.publicKey);
  const requests = new DurableRequests(db, api);
  const kept = pin && (await probeUser(requests, pin)) ? pin : undefined;
  if (kept) await verifyStoredUser(wasm, db, kept.user);
  const { enrollments } = await pendingEnrollments(api);
  const abandoned = enrollments.filter((entry) => kept === undefined || entry.purpose === "signer");
  await Promise.all(
    abandoned.map(async ({ enrollment_id: id }) => {
      await cancelEnrollment(api, id).catch(ignoreUnavailableEnrollment);
      await requests.forgetTarget(messages(id));
    }),
  );
  if (!kept) await clearPairingIdentity(db, api.origin, key.publicKey);
  return { status: "pairing", pin: kept };
}

/**
 * F9 の N（RepairBrowser）が、保存の確定の競合の後に同じ回の再共有を受け直す準備。N は公開の確定まで端末一覧を
 * 読めないので、確定済みの user は自分の確定の照会（storage_challenge が active を返す）と保存した持ち分で確かめる。
 * 確定しなかった旧い登録の片付けは、再共有の送り手（K）が行う。user が確定していなければ識別を消す。
 */
export async function restartRepairPairing(
  wasm: AccountWasm,
  db: DbSource,
  api: ApiClient,
  key: DeviceKey,
): Promise<PairingIdentity | undefined> {
  const pin = await loadPairingIdentity(db, api.origin, key.publicKey);
  const kept = pin && (await probeUser(new DurableRequests(db, api), pin)) ? pin : undefined;
  if (kept) await verifyStoredUser(wasm, db, kept.user);
  else await clearPairingIdentity(db, api.origin, key.publicKey);
  return kept;
}

import type { DeviceList } from "@rime/api-types";
import {
  checkOwnRevocation,
  devices,
  openCurrentDevice,
  type DeviceKey,
} from "../account/index.ts";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import {
  accountOfDeviceKey,
  loadCurrentDeviceKey,
  loadRegistrationProgress,
  parseRegistrationProgress,
  RegistrationProgressConflict,
  type RegistrationProgress,
  loadPairingIdentity,
  observeCurrentDevice,
  isCurrentDeviceRevoked,
  type PairingIdentity,
} from "../storage/index.ts";
import { openPermissionLog, type PermissionLog } from "../sync/index.ts";
import { RegistrationUnverified } from "./registration-unverified.ts";
import { apiFor, type Runtime } from "./runtime.ts";

/** 準備ができた端末。画面はこれを通して lib を呼ぶ。 */
export interface Account {
  rt: Runtime;
  key: DeviceKey;
  api: ApiClient;
  accountId: string;
  identity: PairingIdentity;
  log: PermissionLog;
}

export type Boot =
  | { kind: "none" }
  /** 端末鍵はあるがアカウントに入っていない（別の端末からの追加の途中）。 */
  | { kind: "joining"; key: DeviceKey }
  /** 登録が途中で止まった。 */
  | { kind: "registering"; key: DeviceKey; saved: SavedRegistration }
  | { kind: "revoked" }
  | { kind: "ready"; account: Account; list: DeviceList };

export type SavedRegistration = RegistrationProgress;
export const LEGACY_REGISTRATION = "rime.registration";

function readLegacy(): SavedRegistration | undefined {
  const stored = localStorage.getItem(LEGACY_REGISTRATION);
  if (stored === null) return undefined;
  try {
    const progress = parseRegistrationProgress(JSON.parse(stored));
    if (progress !== undefined) return progress;
  } catch {
    // Keep the old record so the owner can investigate or recover it.
  }
  throw new RegistrationUnverified();
}

function revokedFailure(error: unknown): boolean {
  return error instanceof ApiFailure && ["forbidden", "unauthorized"].includes(error.code);
}

export function openAccount(
  rt: Runtime,
  key: DeviceKey,
  accountId: string,
  identity: PairingIdentity,
): Account {
  const api = apiFor(rt, key);
  const log = openPermissionLog({
    wasm: rt.wasm,
    accountId,
    key,
    db: rt.db,
    anchor: identity.anchor,
    signerKey: identity.signer.groupKey,
    api,
  });
  return { rt, key, api, accountId, identity, log };
}

/** 起動時に、この端末がどの段階かを調べる。 */
// oxlint-disable-next-line eslint/max-lines-per-function -- Boot owns the saved key through the revocation and ready checks.
export async function boot(rt: Runtime): Promise<Boot> {
  const stored = await loadCurrentDeviceKey(rt.db);
  if (stored === null) return { kind: "none" };
  stored.bytes.fill(0);
  const key = await openCurrentDevice(rt.wasm, rt.db);
  const saved = await loadRegistrationProgress(rt.db, rt.origin, key.publicKey)
    .then((row) => row?.progress ?? readLegacy())
    .catch((error: unknown) => {
      key.free();
      if (error instanceof RegistrationProgressConflict) throw new RegistrationUnverified();
      throw error;
    });
  const ref = await observeCurrentDevice(rt.db, rt.origin, { key: key.publicKey });
  if (ref !== undefined && (await isCurrentDeviceRevoked(rt.db, ref))) {
    key.free();
    return { kind: "revoked" };
  }
  const accountId = await accountOfDeviceKey(rt.db, key.publicKey);
  const identity = await loadPairingIdentity(rt.db, rt.origin, key.publicKey);
  if (saved !== undefined || accountId === null || identity === undefined) {
    if (
      ref &&
      (await checkOwnRevocation(
        rt.wasm,
        rt.db,
        apiFor(rt, key).withSignal(AbortSignal.timeout(3000)),
        ref,
      ).catch(() => false))
    ) {
      key.free();
      return { kind: "revoked" };
    }
    if (saved !== undefined) return { kind: "registering", key, saved };
  }
  if (accountId === null || identity === undefined) return { kind: "joining", key };
  const account = openAccount(rt, key, accountId, identity);
  try {
    // 確認ページやキットの期限の判断に使う時計を、このアカウントの API で補正しておく。
    await account.api.server();
    const list = await devices(account.api);
    const self = list.devices.find((device) => device.device_key === key.publicKey);
    if (self?.state !== "active") return { kind: "joining", key };
    return { kind: "ready", account, list };
  } catch (error) {
    if (revokedFailure(error)) {
      if (ref)
        await checkOwnRevocation(
          rt.wasm,
          rt.db,
          account.api.withSignal(AbortSignal.timeout(3000)),
          ref,
        ).catch(() => false);
      key.free();
      return { kind: "revoked" };
    }
    key.free();
    throw error;
  }
}

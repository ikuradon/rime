import type { DeviceList } from "@rime/api-types";
import { devices, openCurrentDevice, type DeviceKey } from "../account/index.ts";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import {
  accountOfDeviceKey,
  loadCurrentDeviceKey,
  loadPairingIdentity,
  type PairingIdentity,
} from "../storage/index.ts";
import { openPermissionLog, type PermissionLog } from "../sync/index.ts";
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

// 登録の再開に要る操作 ID と入力。秘密ではない（nsec と持ち分は保存しない）。
export interface SavedRegistration {
  v: 1;
  kind: "dkg" | "import";
  name: string;
  invite: string | null;
  ops: { account: string; user: string; signer: string };
  /** 移管を申請したときの、登録の ID（秘密ではない）。再読み込み後に状態を取り直すのに使う。 */
  transfer?: { enrollmentId: string };
  /** 有効になった用途ごとの登録の ID。 */
  enrollments?: { user?: string | undefined; signer?: string | undefined };
}

const REGISTRATION_KEY = "rime.registration";

export function readSaved(): SavedRegistration | undefined {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(REGISTRATION_KEY) ?? "null");
    if (
      value !== null &&
      typeof value === "object" &&
      "v" in value &&
      value.v === 1 &&
      "ops" in value &&
      "kind" in value &&
      "name" in value
    ) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- 自分で書いた形を検査済み
      return value as SavedRegistration;
    }
  } catch {
    // 壊れた記録は無いものとして扱う
  }
  return undefined;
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
export async function boot(rt: Runtime): Promise<Boot> {
  const stored = await loadCurrentDeviceKey(rt.db);
  if (stored === null) return { kind: "none" };
  stored.bytes.fill(0);
  const key = await openCurrentDevice(rt.wasm, rt.db);
  const saved = readSaved();
  if (saved !== undefined) return { kind: "registering", key, saved };
  const accountId = await accountOfDeviceKey(rt.db, key.publicKey);
  const identity = await loadPairingIdentity(rt.db, rt.origin, key.publicKey);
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
    if (revokedFailure(error)) return { kind: "revoked" };
    throw error;
  }
}

import type { PushMessage } from "@rime/api-types";
import { wasmCall, type AccountWasm } from "../account/wasm.ts";
import { checked, isNotice } from "../account/responses.ts";
import { checkOwnRevocation, unavailableRevocation } from "../account/revocation.ts";
import { openCurrentDevice } from "../account/index.ts";
import type { ApiClient } from "../api/index.ts";
import {
  applyRevocationNotice,
  observeCurrentDevice,
  type CurrentDeviceRef,
  type DbSource,
  type PairingIdentity,
} from "../storage/index.ts";
import { apiFor, type Runtime } from "../ui/runtime.ts";

export interface RevokedEnv {
  db: DbSource;
  wasm: Pick<AccountWasm, "DeviceShare">;
  /** この端末の鍵で署名する API クライアント。 */
  api: ApiClient;
  origin: string;
  deviceKey: string;
  identity: PairingIdentity;
  current: CurrentDeviceRef;
}

/**
 * revoked の push の処理（設計書 4.6）。push は削除の指示ではなく、照会の合図だけ。
 * - device_key が自分の今の鍵と違えば無視する（別の端末宛て・再登録の後の古い通知）。
 * - 同じなら GET /v1/devices/self/revocation で照会し、RevocationNotice の組のスロットだけを
 *   compare-and-delete する（検証済みのバイト列と同じときだけ消す）。
 * - 持ち分の削除と、この端末の権限ログの消去（墓標、他のタブにも伝わる）は一つの取引。
 */
/** 手元の組（user・signer）のスロットだけ、その組の持ち分として開けるかを確かめる。 */
function slotVerifier(wasm: RevokedEnv["wasm"], identity: PairingIdentity) {
  return (pairId: string, bytes: Uint8Array): boolean => {
    const pair =
      pairId === identity.user.pairId
        ? ({ purpose: "user", groupKey: identity.user.groupKey } as const)
        : pairId === identity.signer.pairId
          ? ({ purpose: "signer", groupKey: identity.signer.groupKey } as const)
          : undefined;
    if (pair === undefined) return false;
    const share = wasmCall(
      () => wasm.DeviceShare.open(bytes, pair.purpose, pair.groupKey),
      "storage_failed",
    );
    try {
      return share.pairId === pairId;
    } finally {
      share.free();
    }
  };
}

export async function handleRevoked(
  env: RevokedEnv,
  message: Extract<PushMessage, { type: "revoked" }>,
): Promise<"handled" | "ignored"> {
  const { db, wasm, api, identity } = env;
  if (message.device_key !== env.deviceKey || message.account_id !== identity.accountId) {
    return "ignored";
  }
  // 起動してから鍵が入れ替わっていないかを、照会の前にもう一度見る（削除の側も同じ鍵を取引内で確かめる）。
  const ref = await observeCurrentDevice(db, api.origin, {
    key: env.deviceKey,
    account: identity.accountId,
  });
  if (ref?.revision !== env.current.revision) return "ignored";
  const notice = checked(await api.request("GET", "/v1/devices/self/revocation"), isNotice);
  if (notice.device_key !== env.deviceKey || notice.account_id !== identity.accountId) {
    return "ignored";
  }
  const outcome = await applyRevocationNotice(
    db,
    env.current,
    notice,
    slotVerifier(wasm, identity),
  );
  return outcome.applied ? "handled" : "ignored";
}

export async function revokeCurrent(
  rt: Runtime,
  message: Extract<PushMessage, { type: "revoked" }>,
): Promise<boolean> {
  const signal = AbortSignal.timeout(25_000);
  const ref = await observeCurrentDevice(rt.db, rt.origin, { key: message.device_key }, signal);
  if (ref === undefined || (ref.account !== undefined && ref.account !== message.account_id))
    return false;
  const key = await openCurrentDevice(rt.wasm, rt.db);
  try {
    if (key.publicKey !== ref.key) return false;
    return await checkOwnRevocation(rt.wasm, rt.db, apiFor(rt, key).withSignal(signal), ref);
  } catch (error) {
    if (unavailableRevocation(error)) return false;
    throw error;
  } finally {
    key.free();
  }
}

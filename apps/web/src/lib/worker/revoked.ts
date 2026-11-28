import type { PushMessage } from "@rime/api-types";
import { wasmCall, type AccountWasm } from "../account/wasm.ts";
import { checked, isNotice } from "../account/responses.ts";
import type { ApiClient } from "../api/index.ts";
import {
  applyRevocationNotice,
  currentDevicePublicKey,
  standaloneWriter,
  STORES,
  type DbSource,
  type PairingIdentity,
} from "../storage/index.ts";
import { clearSharedMailboxIn } from "./shared-mailbox.ts";
import { forgetPermissionLogIn } from "../sync/index.ts";

export interface RevokedEnv {
  db: DbSource;
  wasm: Pick<AccountWasm, "DeviceShare">;
  /** この端末の鍵で署名する API クライアント。 */
  api: ApiClient;
  origin: string;
  deviceKey: string;
  identity: PairingIdentity;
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
  if ((await currentDevicePublicKey(db)) !== env.deviceKey) return "ignored";
  const notice = checked(await api.request("GET", "/v1/devices/self/revocation"), isNotice);
  if (notice.device_key !== env.deviceKey || notice.account_id !== identity.accountId) {
    return "ignored";
  }
  const outcome = await applyRevocationNotice(
    standaloneWriter(db, "revocation"),
    env.deviceKey,
    notice,
    slotVerifier(wasm, identity),
    // 持ち分の削除と、この端末の権限ログの消去（墓標）を一つの取引で確定する。途中で止まっても
    // 半分だけ適用された状態は残らない（コミットされなければどちらも残り、次の照会でやり直せる）。
    {
      stores: [STORES.permissionLog, STORES.approvalMailbox],
      write: (tx) => {
        clearSharedMailboxIn(tx, identity.accountId, env.deviceKey);
        forgetPermissionLogIn(
          { db, origin: api.origin, accountId: identity.accountId, deviceKey: env.deviceKey },
          tx,
        );
      },
    },
  );
  return outcome.applied ? "handled" : "ignored";
}

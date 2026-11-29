import { devices, knownSharesForReshare } from "../account/devices.ts";
import { confirmRevokedPairs } from "../account/revocation.ts";
import type { AccountWasm } from "../account/wasm.ts";
import type { ApiClient } from "../api/index.ts";
import { observeCurrentDevice, type DbSource } from "../storage/index.ts";
import type { WorkerDeps } from "./handler-types.ts";

/**
 * devices_changed の push: GET /v1/devices を認証つきで取り直し、自分がこのアカウントの現役の端末であることを
 * 確かめてから、見えた持ち分を手元に記録する（ページと同じ knownSharesForReshare。消えた持ち分は拒否）。
 * 画面が閉じている・ロック中の端末でも、次に画面を開く前に記録が新しくなる。
 */
export async function refreshDeviceList(env: {
  api: ApiClient;
  db: DbSource;
  accountId: string;
  deviceKey: string;
  wasm?: Pick<AccountWasm, "DeviceShare">;
  report?: WorkerDeps["report"];
}): Promise<void> {
  const current = await observeCurrentDevice(env.db, env.api.origin, {
    key: env.deviceKey,
    account: env.accountId,
  });
  if (current === undefined) return;
  const list = await devices(env.api);
  const self = list.devices.find((device) => device.device_key === env.deviceKey);
  if (env.wasm !== undefined)
    await confirmRevokedPairs(env.wasm, env.db, current, list).catch((error: unknown) => {
      env.report?.("devices.revoked-pairs", error);
    });
  if (list.account_id !== env.accountId || self?.state !== "active") return;
  await knownSharesForReshare(env.db, list, env.accountId, "user", current);
}

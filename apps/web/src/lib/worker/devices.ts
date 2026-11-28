import { devices, knownSharesForReshare } from "../account/devices.ts";
import type { ApiClient } from "../api/index.ts";
import { standaloneWriter, type DbSource } from "../storage/index.ts";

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
}): Promise<void> {
  const list = await devices(env.api);
  const self = list.devices.find((device) => device.device_key === env.deviceKey);
  if (list.account_id !== env.accountId || self?.state !== "active") return;
  await knownSharesForReshare(
    standaloneWriter(env.db, "worker-housekeeping"),
    list,
    env.accountId,
    "user",
  );
}

import type { DeviceInfo, DeviceList } from "@rime/api-types";
import { kitGraceEnded } from "./devices.ts";

/**
 * 復旧の続き（docs/architecture.md 4.7 の「復旧の続き」）が、認証済みの端末一覧から決めること。答えのほかは何も
 * 保存せず、開くたびに一覧から決め直す。
 */

/** 一覧を読めてからこの時間が過ぎたら、古いと言う（ふだんは 30 秒おきに読み直す）。 */
export const LIST_STALE_MS = 75_000;

/**
 * 一覧の読み直しを待つ上限。`app.refresh` の通信の上限（12 秒。`app.svelte.ts` の `DEVICE_REFRESH_TIMEOUT_MS`）より少し長く
 * する。遅いサーバの一覧は待ち、端末の保存が応答しないときだけ、ここで待つのをやめる。
 */
export const LIST_READ_MS = 15_000;

/** この端末のほかに、今も使える端末とキット。 */
export function liveOthers(list: DeviceList, self: string, now: number): DeviceInfo[] {
  return list.devices.filter(
    (device) =>
      device.device_key !== self &&
      (device.state === "active" ||
        (device.state === "revocation_pending" && !kitGraceEnded(device, now))),
  );
}

/** サーバの、キットの失効の猶予（docs/architecture.md 4.6）。 */
const KIT_GRACE = 72 * 3600;

/**
 * 猶予中のキットの失効が、この端末が加わる前に始まったか。その後に始まったものは、この手順で利用者が頼んだ失効で
 * ありうるので、取り消しを勧めない（期限は言う）。
 */
export function pendingBefore(device: DeviceInfo, list: DeviceList, self: string): boolean {
  const since = list.devices.find((entry) => entry.device_key === self)?.created_at;
  return (
    since !== undefined &&
    device.revocation_at !== undefined &&
    device.revocation_at - KIT_GRACE < since
  );
}

/**
 * この端末が加わった後に失効したブラウザ（復旧の前の失効と、復旧に使ったキットは含まない）。だれが失効させたかは一覧から
 * 分からないので、表示は失効した時刻だけを言う。
 */
export function revokedAfter(list: DeviceList, self: string): (DeviceInfo & { at: number })[] {
  const since = list.devices.find((device) => device.device_key === self)?.created_at;
  if (since === undefined) return [];
  return list.devices.flatMap((device) =>
    device.kind === "browser" &&
    device.state === "revoked" &&
    device.revocation_at !== undefined &&
    device.revocation_at >= since
      ? [{ ...device, at: device.revocation_at }]
      : [],
  );
}

/** 失効の手続きに入っていないキットがある。 */
export function hasKit(list: DeviceList): boolean {
  return list.devices.some((device) => device.kind === "recovery_kit" && device.state === "active");
}

/** この端末のほかの、有効なブラウザ。どれがホーム画面の Rime か、今も手元で動くかは、一覧からは分からない。 */
export function otherBrowsers(list: DeviceList, self: string): DeviceInfo[] {
  return list.devices.filter(
    (device) =>
      device.device_key !== self && device.kind === "browser" && device.state === "active",
  );
}

/** 有効な端末とキットの鍵。確かめた結果が、今の一覧についてのものかを比べる。 */
export function activeKeys(list: DeviceList): string {
  return list.devices
    .filter((device) => device.state === "active")
    .map((device) => device.device_key)
    .toSorted()
    .join();
}

/**
 * この端末より後に加わった、有効なブラウザ。この復旧の後に利用者が開いて加えたので、手元にある。前からあるブラウザは、
 * 失くしたものや壊れたものでありうる（t549）。時刻は秒までなので、同じ秒に加わったものは、後とは言えない。
 */
export function addedAfter(list: DeviceList, self: string): DeviceInfo[] {
  const since = list.devices.find((device) => device.device_key === self)?.created_at;
  return since === undefined
    ? []
    : otherBrowsers(list, self).filter((device) => device.created_at > since);
}

/**
 * この端末を失効させても、ほかの端末が許可を失わないか。検証した権限ログの今の世代のメンバー（`members`）に、一覧の
 * ほかの有効な端末とキットがすべて入っているときだけ真。入っていない端末は許可の鍵をまだ持たず、この端末が最後の
 * 渡し手なら、先に失効させると誰も渡せなくなる（t549）。
 */
export function handedOver(list: DeviceList, self: string, members: ReadonlySet<string>): boolean {
  return list.devices.every(
    (device) =>
      device.device_key === self || device.state !== "active" || members.has(device.device_key),
  );
}

function states(list: readonly DeviceInfo[]): string {
  return list
    .map((device) => `${device.device_key}:${device.state}`)
    .toSorted()
    .join();
}

/** 「すべて手元にある」と答えるとき、見ていた一覧と読み直した一覧が同じ端末・同じ状態か。 */
export function sameDevices(a: readonly DeviceInfo[], b: readonly DeviceInfo[]): boolean {
  return states(a) === states(b);
}

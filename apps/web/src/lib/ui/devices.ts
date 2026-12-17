import type { DeviceInfo, DeviceList } from "@rime/api-types";

/** 設計書 4.5 の上限（現役のブラウザ 128 台、復旧キット 16 個）。 */
export const MAX_BROWSERS_NOTE = "現役のブラウザは 128 台、復旧キットは 16 個までです。";

/** 設計書 10 章: 再共有の開始時に既知の検証点が上限に達していると conflict になる。 */
export const MAX_KNOWN_SHARES = 1024;

/** サーバ時刻が分かっているか。分かる前の `now`（0 など）で残り時間を言わない（L73）。 */
function serverTimeKnown(now: number): boolean {
  return Number.isFinite(now) && now > 0;
}

/**
 * 設計書 4.6 の文面。キットの失効が 72 時間の猶予に入っているときに見せる。
 * サーバ時刻がまだ分からないときは、残りを推し量らず何も言わない（`undefined`）。
 */
export function kitGraceMessage(device: DeviceInfo, now: number): string | undefined {
  if (device.kind !== "recovery_kit" || device.state !== "revocation_pending") return undefined;
  if (!serverTimeKnown(now)) return undefined;
  if (kitGraceEnded(device, now)) return undefined;
  const left = Math.max(0, (device.revocation_at ?? now) - now);
  const days = Math.ceil(left / 86_400);
  const when = left < 86_400 ? `あと ${Math.max(1, Math.ceil(left / 3600))} 時間` : `${days} 日後`;
  return `キットの失効が ${when} に効きます。心当たりがなければ取り消してください`;
}

/**
 * 猶予の期限（サーバ時刻）に達したのに、取得済みの一覧がまだ「猶予中」のままか。
 * サーバ時刻が分からないうちは `false`（達したとも言わない）。
 */
export function kitGraceEnded(device: DeviceInfo, now: number): boolean {
  return (
    serverTimeKnown(now) &&
    device.kind === "recovery_kit" &&
    device.state === "revocation_pending" &&
    (device.revocation_at ?? Number.POSITIVE_INFINITY) <= now
  );
}

/**
 * 再共有が conflict になる上限に近いか。サーバの台帳と同じく、用途（A・B）ごとに、
 * 保留でない組の検証点を数え、どちらかが上限に達したら追加できない。
 */
export function knownShareLoad(list: DeviceList): { count: number; near: boolean; full: boolean } {
  const perPurpose = (purpose: "user" | "signer") =>
    new Set(
      list.devices.flatMap((device) =>
        device.pairs
          .filter((pair) => pair.purpose === purpose && pair.state !== "pending")
          .map((pair) => pair.device_share),
      ),
    ).size;
  const count = Math.max(perPurpose("user"), perPurpose("signer"));
  return { count, near: count >= MAX_KNOWN_SHARES * 0.9, full: count >= MAX_KNOWN_SHARES };
}

export const STATE_LABELS: Record<DeviceInfo["state"], string> = {
  enrolling: "追加中",
  active: "有効",
  revocation_pending: "失効の猶予中",
  revoked: "失効済み",
};

export const KIND_LABELS: Record<DeviceInfo["kind"], string> = {
  browser: "ブラウザ",
  recovery_kit: "復旧キット",
};

/**
 * ホームの「復旧キット」の数と同じ数え方（有効と、失効の猶予の間）。一覧を読めていなければ `undefined`
 * （読めていない数を 0 と言わない。L73）。
 */
export function countKits(list: DeviceList | undefined): number | undefined {
  return list?.devices.filter(
    (device) =>
      device.kind === "recovery_kit" &&
      (device.state === "active" || device.state === "revocation_pending"),
  ).length;
}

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
 * `advise` を偽にすると、期限だけを言い、取り消しを勧めない（利用者が今頼んだ失効。復旧の続き）。
 * `stale`（一覧が古いか読めていない）でも、心当たりのない失効の知らせは消さず、最後に読めたときのものとして言う。
 */
export function kitGraceMessage(
  device: DeviceInfo,
  now: number,
  advise = true,
  stale = false,
): string | undefined {
  if (device.kind !== "recovery_kit" || device.state !== "revocation_pending") return undefined;
  if (!serverTimeKnown(now)) return undefined;
  if (kitGraceEnded(device, now)) return undefined;
  const left = Math.max(0, (device.revocation_at ?? now) - now);
  const days = Math.ceil(left / 86_400);
  const when = left < 86_400 ? `あと ${Math.max(1, Math.ceil(left / 3600))} 時間` : `${days} 日後`;
  return `${stale ? "最後に読めたときの情報では、" : ""}キットの失効が ${when} に効きます。${advise ? "心当たりがなければ取り消してください" : ""}`;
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

/**
 * 一覧と詳細に出す状態。一覧が古いか読めていない（`stale`）間は、最後に読めたときの状態だと言う。失効だけは戻らないので、
 * 古い一覧でもそのまま言える。公開をまだ一度も確かめていなければ（`unchecked`）、公開待ちだったとは言わない。
 */
export function stateLabel(
  device: DeviceInfo,
  { pending, stale, unchecked }: { pending: boolean; stale: boolean; unchecked: boolean },
): string {
  if (stale && pending && unchecked)
    return `最後に読めたときは「${STATE_LABELS[device.state]}」（権限ログの公開は未確認）`;
  const label = pending
    ? "権限ログの公開待ち"
    : kitUnfinished(device)
      ? "未完了（使えません）"
      : kitHalfRegistered(device)
        ? "片方だけ登録（使えません）"
        : STATE_LABELS[device.state];
  return stale && device.state !== "revoked" ? `最後に読めたときは「${label}」` : label;
}

/**
 * 登録が終わらないまま閉じた復旧キット。閉じたキットをサーバは一覧に出さないが、片方の組だけが確定していたものは、組が
 * 失効した後も（既知の検証点のため）`enrolling` のまま一覧に残る。
 */
export function kitUnfinished(device: DeviceInfo): boolean {
  return (
    device.kind === "recovery_kit" &&
    device.state === "enrolling" &&
    device.pairs.length > 0 &&
    device.pairs.every((pair) => pair.state === "revoked")
  );
}

/**
 * 片方の組だけが確定した復旧キット。もう片方の登録が続いているか、閉じたか（やめた後など）は、一覧からは分からない。
 * 閉じていれば、確定した組が期限で失効して `kitUnfinished` になる。
 */
export function kitHalfRegistered(device: DeviceInfo): boolean {
  return (
    device.kind === "recovery_kit" &&
    device.state === "enrolling" &&
    device.pairs.some((pair) => pair.state === "active")
  );
}

/** この画面で始めたキットの試み。同じコード（同じ鍵）を別の画面でも追加できるので、アカウントと組の id まで合わせる。 */
export interface KitScope {
  account: string | undefined;
  key: string;
  pairs: { readonly user: string; readonly signer: string } | undefined;
}

/**
 * 一覧から分かる、この試みの様子。
 * - `ended`: 有効にならないまま登録が閉じた（サーバは一覧に出さないか、この試みの組が失効している）。
 * - `member`: この試みの組が両方有効で、権限ログの公開だけを待つ。
 * - `other`: 一覧は別のアカウントのものか、同じ鍵が別の試みの組で登録されている。この試みの結果とは言わない。
 * - `waiting`: まだ組が無い（この試みのものか別の試みのものかは分からない）、または一覧を読めない。
 */
export function kitProgress(
  list: DeviceList | undefined,
  { account, key, pairs }: KitScope,
  now: number,
): "waiting" | "member" | "ended" | "revoked" | "other" {
  if (list === undefined) return "waiting";
  if (list.account_id !== account) return "other";
  const entry = list.devices.find((device) => device.device_key === key);
  if (entry === undefined) return "ended";
  if (
    entry.state === "revoked" ||
    (entry.revocation_at !== undefined && entry.revocation_at <= now)
  )
    return "revoked";
  const own = entry.pairs.filter((pair) => pair.pair_id === pairs?.[pair.purpose]);
  if (entry.state === "enrolling") {
    if (own.some((pair) => pair.state === "revoked")) return "ended";
    return entry.pairs.some((pair) => pair.state === "active" && !own.includes(pair))
      ? "other"
      : "waiting";
  }
  return own.filter((pair) => pair.state === "active").length === 2 ? "member" : "other";
}

/** 作成中（まだどちらの組も確定していない）の復旧キットか。 */
export function kitInProgress(device: DeviceInfo): boolean {
  return (
    device.kind === "recovery_kit" && device.state === "enrolling" && device.pairs.length === 0
  );
}

export const KIND_LABELS: Record<DeviceInfo["kind"], string> = {
  browser: "ブラウザ",
  recovery_kit: "復旧キット",
};

/** 同じ名前の端末を見分けるための、種類・追加の日時・鍵の先頭（復旧の続きの一覧と、失効の確かめの窓）。 */
export function deviceFacts(device: DeviceInfo): string {
  const added = new Date(device.created_at * 1000).toLocaleString("ja-JP");
  return `${KIND_LABELS[device.kind]}・追加 ${added}・鍵 ${keyStart(device)}`;
}

/** 端末鍵の先頭（照合に使える全桁ではないので、続きがあることを示す）。 */
export function keyStart(device: DeviceInfo): string {
  return `${device.device_key.slice(0, 8)}…`;
}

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

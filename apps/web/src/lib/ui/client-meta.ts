/**
 * クライアントが申告したメタデータの無害化（設計 5.5）。申告したアプリの鍵 C は分かっても、
 * 名称・サイトの所有は検証できないので、常に `{ name, host }` に落として「未検証」と一緒に出す。
 * 画像は読まない・取得しない・保存しない。
 */
export interface ClientMeta {
  name: string | null;
  host: string | null;
}

export const NO_META: ClientMeta = { name: null, host: null };

const MAX_JSON_BYTES = 2048;
const MAX_NAME_SCALARS = 64;
const encoder = new TextEncoder();

// 制御文字（改行・タブを含む）、行・段落の区切り、bidi 制御（ALM・LRM・RLM・埋め込み・分離）。
const REMOVED = /[\p{Cc}\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/gu;

export function sanitizeName(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.isWellFormed()) return null;
  // 除去と空白の整形を先にしてから NFC にする（除去で隣り合った基底文字と結合文字を合成させる）。
  let name = raw.replaceAll(REMOVED, "").replaceAll(/\s+/gu, " ").trim().normalize("NFC");
  // 切った後も NFC であること。NFC は文字数を増やす場合があるので、収まるまで繰り返す。
  for (let round = 0; round < 3; round += 1) {
    const scalars = Array.from(name);
    if (scalars.length <= MAX_NAME_SCALARS && name === name.normalize("NFC")) break;
    name = scalars.slice(0, MAX_NAME_SCALARS).join("").trim().normalize("NFC");
  }
  return name === "" ? null : name;
}

/** 申告の URL（入力）の上限。正規化した後のホストの上限とは別に数える。 */
const MAX_URL_BYTES = 512;
/**
 * 新しい v2 の申告（L50）だけに掛ける、正規化した（IDNA で ASCII にした）ホスト名の上限。DNS の名前の上限と
 * 同じ。v3 の表示・QR と貼り付け・通知は、従来のホストの正規化（上限なし）のまま（旧い v3 の digest を保つ）。
 */
const MAX_CLAIMED_HOSTNAME_BYTES = 253;

/**
 * 解析した URL から、正規のホスト（ASCII のホスト名と実効のポート）を採る。`maxHostname` を渡したときは、
 * 正規化した後のホスト名がそれを越えれば null。
 */
function canonicalHost(url: URL, maxHostname = Number.POSITIVE_INFINITY): string | null {
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.hash !== "") {
    return null;
  }
  const { hostname, port } = url;
  if (hostname === "" || hostname.length > maxHostname || !/^[\u0021-\u007E]+$/u.test(hostname))
    return null;
  return port === "" ? hostname : `${hostname}:${port}`;
}

/** 512 バイトまでの絶対 HTTPS URL（ユーザー情報・フラグメントなし）。 */
function claimUrl(raw: unknown): URL | null {
  if (typeof raw !== "string" || !raw.isWellFormed()) return null;
  if (encoder.encode(raw).length > MAX_URL_BYTES) return null;
  // URL パーサは空白・改行を黙って捨てる。申告値は一字でも混ざっていれば捨てる。
  if (/[\p{Cc}\s#]/u.test(raw)) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/** 512 バイトまでの絶対 HTTPS URL（ユーザー情報・フラグメントなし）から、ASCII ホストと実効ポートだけを採る（従来の規則）。 */
export function sanitizeHost(raw: unknown): string | null {
  const url = claimUrl(raw);
  return url === null ? null : canonicalHost(url);
}

/** 新しい v2 の申告のホスト。従来の規則に、正規化した後のホスト名の上限を足す。生成と読取りが同じ規則を使う。 */
function sanitizeClaimedHost(raw: unknown): string | null {
  const url = claimUrl(raw);
  return url === null ? null : canonicalHost(url, MAX_CLAIMED_HOSTNAME_BYTES);
}

/** `sanitizeClaimedHost` が返しうる値か（入力の URL の上限は掛けず、同じホストの規則で照合する）。 */
function isCanonicalHost(host: string): boolean {
  if (/[\p{Cc}\s#]/u.test(host)) return false;
  let url: URL;
  try {
    url = new URL(`https://${host}`);
  } catch {
    return false;
  }
  return canonicalHost(url, MAX_CLAIMED_HOSTNAME_BYTES) === host;
}

export function toMeta(name: unknown, url: unknown): ClientMeta {
  return { name: sanitizeName(name), host: sanitizeHost(url) };
}

/**
 * 共有の表示（L50）に載せる正規の形。両方とも値が無ければ undefined（項目を省く）。片方だけなら、もう一方は null。
 * 両方 null のオブジェクトは作らない（空の申告は、旧い表示と同じ digest になる）。
 */
export function claimedMeta(meta: ClientMeta): ClientMeta | undefined {
  return meta.name === null && meta.host === null
    ? undefined
    : { name: meta.name, host: meta.host };
}

/** 新しい v2 の書き手（L50）の申告。名前は `sanitizeName`、ホストは上限つきの規則。空なら undefined。 */
export function claimedMetaOf(name: unknown, url: unknown): ClientMeta | undefined {
  return claimedMeta({ name: sanitizeName(name), host: sanitizeClaimedHost(url) });
}

/** 平文 v2 の読取り: `claimedMetaOf(…)` が書く形だけを受ける（無害化の後の値と一字でも違えば拒む）。 */
export function isClaimedMeta(value: unknown): value is ClientMeta {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes("name") || !keys.includes("host")) return false;
  const name: unknown = Reflect.get(value, "name");
  const host: unknown = Reflect.get(value, "host");
  if (name === null && host === null) return false;
  return (
    (name === null || (typeof name === "string" && sanitizeName(name) === name)) &&
    (host === null || (typeof host === "string" && isCanonicalHost(host)))
  );
}

/** `connect` の第 4 引数（UTF-8 2 KiB までの JSON オブジェクト）。認識する値は文字列だけ。 */
export function metaFromJson(text: unknown): ClientMeta {
  const fields = clientMetadataFields(text);
  return toMeta(fields["name"], fields["url"]);
}

/** Only bounded JSON objects can supply client claims. */
export function clientMetadataFields(text: unknown): Record<string, unknown> {
  if (typeof text !== "string" || encoder.encode(text).length > MAX_JSON_BYTES) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return {};
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value));
}

/** C の短縮鍵（先頭と末尾）。完全な鍵は別に展開して照合させる。 */
export function shortKey(key: string): string {
  return key.length <= 14 ? key : `${key.slice(0, 8)}…${key.slice(-6)}`;
}

/** 文字列だけの要約（通知や履歴の本文用）。名称が空なら C の短縮鍵。 */
export function unverifiedText(meta: ClientMeta, client: string): string {
  const who = meta.name === null ? shortKey(client) : `『${meta.name}』 · ${shortKey(client)}`;
  return meta.host === null
    ? `未検証のアプリ ${who}`
    : `未検証のアプリ ${who}（未検証のサイト ${meta.host}）`;
}

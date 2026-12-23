// ビルド時の観測の設定（vite.config.ts が読む）。既定（フラグなし）は何も有効にせず、CSP も変えない。
// DSN の実値はリポジトリに置かず、ビルドの環境変数だけで渡す。

export interface ObservabilityBuild {
  /** `PUBLIC_RIME_OBS_BUILD=1` のときだけ true。false のとき SDK のコードはバンドルに入らない。 */
  readonly enabled: boolean;
  /** バンドルに埋め込む DSN。無効のビルドでは空。 */
  readonly dsn: string;
  /** CSP の connect-src に足す DSN の origin。無効のビルドでは undefined。 */
  readonly origin: Origin | undefined;
}

/** CSP のホスト指定（SvelteKit の型）に合う origin。vite.config.ts は、検査済みの API の origin もこの型で渡す。 */
export type Origin = `https://${string}.${string}`;

const DISABLED: ObservabilityBuild = { enabled: false, dsn: "", origin: undefined };

/**
 * Sentry の DSN（`https://<公開キー>@<ホスト>[:ポート]/<プロジェクト ID>`）の origin を返す。
 * HTTPS のみ。秘密キー（`user:password`）・クエリ・フラグメントのある DSN は拒否する。
 */
export function dsnOrigin(dsn: string): Origin {
  let url: URL;
  try {
    url = new URL(dsn);
  } catch {
    throw new Error("The observability DSN is not a URL");
  }
  const valid =
    url.protocol === "https:" &&
    url.username !== "" &&
    url.password === "" &&
    url.hostname !== "" &&
    url.search === "" &&
    url.hash === "" &&
    /^(?:\/[A-Za-z0-9._~-]+)*\/\d+$/u.test(url.pathname);
  const origin = `https://${url.host}`;
  if (!valid || !isOrigin(origin))
    throw new Error(
      "The observability DSN must be an HTTPS DSN with a public key and a dotted host",
    );
  return origin;
}

function isOrigin(value: string): value is Origin {
  return /^https:\/\/[^/]+\.[^/]+$/u.test(value);
}

/**
 * ビルドの環境変数から観測の設定を決める。フラグが `1` でなければ DSN があっても無効（DSN は無視する）。
 * フラグが `1` で DSN が不正または空ならビルドを失敗させる。
 */
export function observabilityBuild(
  flag: string | undefined,
  dsn: string | undefined,
): ObservabilityBuild {
  if (flag === undefined || flag === "" || flag === "0") return DISABLED;
  if (flag !== "1") throw new Error("PUBLIC_RIME_OBS_BUILD must be 1, 0 or empty");
  const value = (dsn ?? "").trim();
  return { enabled: true, dsn: value, origin: dsnOrigin(value) };
}

/** connect-src の値。API を分けず、観測も無効のビルドは `["self"]` のまま（CSP は変わらない）。 */
export function connectSrc(
  build: ObservabilityBuild,
  api: Origin | null = null,
): ("self" | Origin)[] {
  return [
    "self",
    ...(api === null ? [] : [api]),
    ...(build.origin === undefined ? [] : [build.origin]),
  ];
}

// 実行時の設定。有効なビルドでも、同じオリジンの `/rime-obs.json` が `{"enabled": true}` のときだけ送る
// （ファイルがない・読めない・形が違う場合は無効）。ファイルは配信側が置く。リポジトリには置かない。

export const RUNTIME_CONFIG_PATH = "/rime-obs.json";
const MAX_BYTES = 1024;
const TIMEOUT_MS = 3000;
const ENVIRONMENT = /^[a-z0-9._-]{1,32}$/u;

export interface RuntimeConfig {
  readonly environment: string;
}

/** 設定の本文を読む。`enabled` が真偽値の `true` のときだけ有効。 */
export function parseRuntimeConfig(text: string): RuntimeConfig | null {
  if (text.length > MAX_BYTES) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    value === null ||
    typeof value !== "object" ||
    !("enabled" in value) ||
    value.enabled !== true
  )
    return null;
  const environment = "environment" in value ? value.environment : undefined;
  return {
    environment:
      typeof environment === "string" && ENVIRONMENT.test(environment)
        ? environment
        : "verification",
  };
}

/** 同一オリジンから設定を取る。失敗はすべて無効（null）。Cookie は送らず、HTTP キャッシュも使わない。 */
export async function loadRuntimeConfig(
  fetchFn: typeof fetch = fetch,
): Promise<RuntimeConfig | null> {
  try {
    const response = await fetchFn(RUNTIME_CONFIG_PATH, {
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return response.ok ? parseRuntimeConfig(await response.text()) : null;
  } catch {
    return null;
  }
}

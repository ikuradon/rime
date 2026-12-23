/**
 * アプリ・キット・API の origin。API を設定しなければ null（API はアプリと同じ origin から配る）。キットのページは、
 * サーバを取られても変えられないよう、アプリとも API とも別の origin に置く。
 */
export function recoveryOrigins(web?: string, kit?: string, api?: string) {
  const webOrigin = origin(web ?? "https://localhost:8443");
  const kitOrigin = origin(kit ?? "http://localhost:5174");
  if (webOrigin === kitOrigin) throw new Error("The recovery and WebApp origins must differ");
  const apiOrigin = api === undefined ? null : origin(api);
  if (apiOrigin === kitOrigin) throw new Error("The recovery and API origins must differ");
  return { webOrigin, kitOrigin, apiOrigin };
}

function origin(value: string): `https://${string}` | `http://${string}` {
  const url = new URL(value);
  if (
    url.origin !== value ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))
    )
  )
    throw new Error("Recovery requires a canonical HTTPS origin or local development origin");
  return url.protocol === "https:" ? `https://${url.host}` : `http://${url.host}`;
}

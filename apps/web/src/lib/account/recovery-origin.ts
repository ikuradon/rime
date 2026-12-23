type CanonicalOrigin = `https://${string}` | `http://${string}`;

/**
 * アプリ・キット・API の origin。API を設定しなければ null（API はアプリと同じ origin から配る）。キットのページは、
 * サーバを取られても変えられないよう、アプリとも API とも別の origin に置く。
 */
export function recoveryOrigins(web?: string, kit?: string, api?: string) {
  const webOrigin = origin("PUBLIC_RIME_WEB_ORIGIN", web ?? "https://localhost:8443");
  const kitOrigin = origin("PUBLIC_RIME_KIT_ORIGIN", kit ?? "http://localhost:5174");
  if (webOrigin === kitOrigin) throw new Error("The recovery and WebApp origins must differ");
  const apiOrigin = api === undefined ? null : origin("PUBLIC_RIME_API_ORIGIN", api);
  if (apiOrigin === kitOrigin) throw new Error("The recovery and API origins must differ");
  return { webOrigin, kitOrigin, apiOrigin };
}

function origin(setting: string, value: string): CanonicalOrigin {
  if (!isCanonical(value))
    throw new Error(
      `${setting} must be one lowercase https://host[:port] (http only for localhost and 127.0.0.1)`,
    );
  return value;
}

/**
 * サーバの `check_origin`（crates/rime-api/src/auth.rs）と同じ規則。値は CSP にそのまま入るので、URL としては
 * 読める `*.example.com` や `;` 付きのホストをここで断る。api/client.ts が断る値は、すべてここでも断る。
 */
function isCanonical(value: string): value is CanonicalOrigin {
  try {
    const url = new URL(value);
    return (
      url.origin === value &&
      url.hostname.length <= 253 &&
      /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u.test(url.hostname) &&
      !url.hostname.includes("..") &&
      url.port !== "0" &&
      (url.protocol === "https:" ||
        (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))
    );
  } catch {
    return false;
  }
}

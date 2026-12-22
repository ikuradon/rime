/** 接続アプリの詳細のシート（`/clients?sheet=client&c=<クライアント鍵の先頭 16 桁>`）へのリンク。 */
const CLIENTS_PATH = "/clients";
const PREFIX = /^[0-9a-f]{16}$/u;

export function clientUrl(client: string): `${typeof CLIENTS_PATH}?${string}` {
  return `${CLIENTS_PATH}?${new URLSearchParams({ sheet: "client", c: client.slice(0, 16) }).toString()}`;
}

/** 通知と SW のメッセージからは、同じオリジンの、この形のリンクだけを受け付ける。 */
export function clientTarget(path: unknown, origin: string): URL | null {
  if (typeof path !== "string" || !path.startsWith(`${CLIENTS_PATH}?`)) return null;
  const prefix = new URL(path, origin).searchParams.get("c") ?? "";
  return PREFIX.test(prefix) ? new URL(clientUrl(prefix), origin) : null;
}

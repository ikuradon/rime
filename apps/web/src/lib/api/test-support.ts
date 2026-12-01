import type { ServerInfo } from "@rime/api-types";

export function serverInfo(protocol: 1 | 2): ServerInfo {
  return {
    api_version: protocol,
    server_time: 1_800_000_000,
    server_version: "test",
    vapid_public_key: "",
    relay_url: "wss://rime.example/relay",
    registration: "open",
  };
}

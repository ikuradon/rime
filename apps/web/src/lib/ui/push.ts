import type { ServerInfo } from "@rime/api-types";
import { subscribePush, syncPushOnStartup, type PushDependencies } from "../push/index.ts";
import type { Account } from "./account-flow.ts";

export type PushStatus = NotificationPermission | "unsupported";

async function dependencies(account: Account): Promise<PushDependencies | undefined> {
  if (
    !("serviceWorker" in navigator) ||
    !("PushManager" in window) ||
    !("Notification" in window)
  ) {
    return undefined;
  }
  const registration = await navigator.serviceWorker.ready;
  return {
    pushManager: registration.pushManager,
    notification: Notification,
    request: async (request) => {
      await (request.method === "PUT"
        ? account.api.request("PUT", request.path, request.body)
        : account.api.request("DELETE", request.path));
    },
  };
}

/** 起動時の配線: 許可済みなら購読をサーバに登録し直す。許可がなくても画面は壊れない。 */
export async function startPush(account: Account, info: ServerInfo): Promise<PushStatus> {
  try {
    const deps = await dependencies(account);
    if (deps === undefined) return "unsupported";
    return await syncPushOnStartup(info, deps);
  } catch {
    return "unsupported";
  }
}

/** 利用者の操作（ボタン）から呼ぶ。 */
export async function enablePush(account: Account, info: ServerInfo): Promise<PushStatus> {
  const deps = await dependencies(account);
  if (deps === undefined) return "unsupported";
  return subscribePush(info, deps);
}

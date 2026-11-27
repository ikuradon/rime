import { CONFIRM_NAVIGATION, confirmationTarget } from "../ui/confirm-contract.ts";

interface WindowLike {
  readonly url: string;
  focus(): Promise<unknown>;
  navigate(url: string): Promise<WindowLike | null>;
  postMessage(message: unknown): void;
}

export interface ClientsLike {
  matchAll(options: { type: "window"; includeUncontrolled: true }): Promise<readonly WindowLike[]>;
  openWindow(url: string): Promise<unknown>;
}

/**
 * 確認の通知は起動済みの PWA を再利用する。iOS で navigate が効かない場合に備えて
 * ページ側にも遷移先を知らせる。
 */
export async function openNotificationTarget(
  clients: ClientsLike,
  origin: string,
  data: unknown,
): Promise<void> {
  if (data === null || typeof data !== "object" || !("url" in data)) return;
  const home = data.url === "/";
  const target = home ? new URL("/", origin) : confirmationTarget(data.url, origin);
  if (target === null) return;
  const open = await clients.matchAll({ type: "window", includeUncontrolled: true });
  const local = open.filter((client) => {
    try {
      return new URL(client.url).origin === origin;
    } catch {
      return false;
    }
  });
  const same = local.find((client) => client.url.split("#")[0] === target.href);
  const existing = same ?? (home ? undefined : local[0]);
  if (existing === undefined) {
    await clients.openWindow(target.href);
    return;
  }
  await existing.focus().catch(() => {});
  if (home) return;
  let recipient = existing;
  if (same === undefined) {
    try {
      recipient = (await existing.navigate(target.href)) ?? existing;
    } catch {
      // navigate が失敗しても、アプリ側の受信処理に任せる。
    }
  }
  // Client の URL が一致していても、アプリ内ですでに別の画面に進んでいる場合がある。
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Service Worker の WindowClient
  recipient.postMessage({ type: CONFIRM_NAVIGATION, url: target.pathname + target.search });
}

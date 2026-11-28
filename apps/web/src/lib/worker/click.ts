import { CONFIRM_NAVIGATION, confirmationTarget } from "../ui/confirm-contract.ts";

import type { WorkerEvent } from "./diagnostics.ts";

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
// oxlint-disable-next-line eslint/max-lines-per-function -- Record each route and its outcome in order.
export async function openNotificationTarget(
  clients: ClientsLike,
  origin: string,
  data: unknown,
  trace: (event: WorkerEvent) => void = () => {},
): Promise<void> {
  if (data === null || typeof data !== "object" || !("url" in data)) {
    trace("click-invalid");
    return;
  }
  const home = data.url === "/";
  const target = home ? new URL("/", origin) : confirmationTarget(data.url, origin);
  if (target === null) {
    trace("click-invalid");
    return;
  }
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
    trace("click-open");
    const opened = await clients.openWindow(target.href);
    trace(opened === null ? "click-failed" : "click-done");
    return;
  }
  trace("click-focus");
  const focused = await existing.focus().then(
    () => true,
    () => false,
  );
  if (!focused) trace("click-focus-failed");
  if (home) {
    trace(focused ? "click-done" : "click-failed");
    return;
  }
  let recipient = existing;
  if (same === undefined) {
    trace("click-navigate");
    try {
      const navigated = await existing.navigate(target.href);
      if (navigated === null) trace("click-navigate-failed");
      else recipient = navigated;
    } catch {
      trace("click-navigate-failed");
      // navigate が失敗しても、アプリ側の受信処理に任せる。
    }
  }
  // Client の URL が一致していても、アプリ内ですでに別の画面に進んでいる場合がある。
  trace("click-message");
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Service Worker の WindowClient
  recipient.postMessage({ type: CONFIRM_NAVIGATION, url: target.pathname + target.search });
  trace("click-done");
}

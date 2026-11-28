import {
  CONFIRM_NAVIGATION,
  CONFIRM_PATH,
  confirmationTarget,
  sameSharedConfirmation,
  type ConfirmationClickMessage,
} from "../ui/confirm-contract.ts";

import type { LocalEvent, WorkerEvent } from "./diagnostics.ts";
import { probeTarget } from "./notification-probe.ts";

declare const RIME_NOTIFICATION_PROBE: boolean;

interface WindowLike {
  readonly id?: string;
  readonly url: string;
  focus(): Promise<unknown>;
  navigate(url: string): Promise<WindowLike | null>;
  postMessage(message: unknown, transfer?: Transferable[]): void;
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
  {
    shared = false,
    localTrace,
    currentRoute,
    broadcast,
  }: {
    shared?: boolean;
    localTrace?: (event: LocalEvent, count?: number) => void;
    currentRoute?: (client: WindowLike) => Promise<string | undefined>;
    broadcast?: (clientId: string, message: ConfirmationClickMessage) => Promise<boolean>;
  } = {},
): Promise<void> {
  if (data === null || typeof data !== "object" || !("url" in data)) {
    trace("click-invalid");
    return;
  }
  const home = data.url === "/";
  const target = home
    ? new URL("/", origin)
    : (confirmationTarget(data.url, origin) ??
      (RIME_NOTIFICATION_PROBE ? probeTarget(data.url, origin) : null));
  if (target === null) {
    trace("click-invalid");
    return;
  }
  let open: readonly WindowLike[] = [];
  try {
    open = await clients.matchAll({ type: "window", includeUncontrolled: true });
  } catch (error) {
    if (localTrace === undefined) throw error;
    localTrace("click-clients-failed");
  }
  const local = open.filter((client) => {
    try {
      return new URL(client.url).origin === origin;
    } catch {
      return false;
    }
  });
  localTrace?.("click-clients", local.length);
  const openTarget = async (): Promise<boolean> => {
    trace("click-open");
    try {
      const opened = await clients.openWindow(target.href);
      localTrace?.(opened === null ? "click-open-empty" : "click-open-ok");
      return opened !== null;
    } catch (error) {
      localTrace?.("click-open-failed");
      if (localTrace === undefined) throw error;
      return false;
    }
  };
  const sharedConfirmation = shared && target.pathname === CONFIRM_PATH;
  const matches = (href: string): boolean => {
    return href.split("#")[0] === target.href || (shared && sameSharedConfirmation(href, target));
  };
  const routes =
    sharedConfirmation && currentRoute !== undefined
      ? await Promise.all(
          local.map((client) =>
            currentRoute(client).then(
              (href) => href ?? null,
              () => null,
            ),
          ),
        )
      : local.map(({ url }) => url);
  const known = routes.findIndex((href) => href !== null && matches(href));
  const possible = local.findIndex(
    (client, index) => routes[index] === null && matches(client.url),
  );
  const selected = known >= 0 ? known : possible >= 0 ? possible : home ? -1 : 0;
  const existing = local[selected];
  if (existing === undefined) {
    trace((await openTarget()) ? "click-done" : "click-failed");
    return;
  }
  trace("click-focus");
  let focused = false;
  try {
    await existing.focus();
    focused = true;
    localTrace?.("click-focus-ok");
  } catch {
    trace("click-focus-failed");
  }
  if (home) {
    trace(focused ? "click-done" : "click-failed");
    return;
  }
  const message = { type: CONFIRM_NAVIGATION, url: target.pathname + target.search } as const;
  const deliver = (client: WindowLike, hint: typeof message): boolean => {
    trace("click-message");
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Service Worker の WindowClient
      client.postMessage(hint);
      localTrace?.("click-message-ok");
      return true;
    } catch (error) {
      localTrace?.("click-message-failed");
      if (localTrace === undefined && !sharedConfirmation) throw error;
      return false;
    }
  };
  let atTarget = selected === known || selected === possible;
  if (sharedConfirmation) {
    const hint = { ...message, attempt: crypto.randomUUID() };
    const sent = deliver(existing, hint);
    const heard =
      existing.id !== undefined && broadcast !== undefined
        ? await broadcast(existing.id, hint)
        : false;
    if (focused || sent || heard || atTarget) {
      trace("click-done");
      return;
    }
  }

  let recipient = existing;
  if (!atTarget) {
    trace("click-navigate");
    try {
      const navigated = await existing.navigate(target.href);
      if (navigated === null) trace("click-navigate-failed");
      else {
        recipient = navigated;
        atTarget = true;
        localTrace?.("click-navigate-ok");
      }
    } catch {
      trace("click-navigate-failed");
      // navigate が失敗しても、アプリ側の受信処理に任せる。
    }
  }
  // A shared confirmation already received both hints before falling back to navigation.
  const sent = !sharedConfirmation && deliver(recipient, message);
  trace(sent || atTarget || (await openTarget()) ? "click-done" : "click-failed");
}

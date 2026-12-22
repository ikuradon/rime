import { confirmationFromFragment } from "../ui/confirm-fragment.ts";
import { clientTarget } from "../ui/client-link.ts";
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

type RouteLookup = (client: WindowLike) => Promise<string | undefined>;
const versionedRoute = /^#rime-route=[0-9a-f-]{36}:[0-9]+$/u;
const pendingFallbacks = new Map<string, Promise<boolean>>();

async function observeRoute(lookup: RouteLookup | undefined, client: WindowLike, origin: string) {
  try {
    const href = await lookup?.(client);
    if (href === undefined) return null;
    const route = new URL(href);
    return route.origin === origin && versionedRoute.test(route.hash) ? route.href : null;
  } catch {
    return null;
  }
}

/** Concurrent taps share the first fallback and its deadline. */
async function joinFallback(key: string, move: () => Promise<boolean>): Promise<boolean> {
  const pending = pendingFallbacks.get(key);
  if (pending !== undefined) return pending;
  const operation = Promise.resolve().then(move);
  pendingFallbacks.set(key, operation);
  try {
    return await operation;
  } finally {
    pendingFallbacks.delete(key);
  }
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
    currentRoute?: RouteLookup;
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
      clientTarget(data.url, origin) ??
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
  const matches = (href: string | null | undefined): boolean => {
    if (href === null || href === undefined) return false;
    return href.split("#")[0] === target.href || (shared && sameSharedConfirmation(href, target));
  };
  const routes = sharedConfirmation
    ? await Promise.all(local.map((client) => observeRoute(currentRoute, client, origin)))
    : local.map(({ url }) => url);
  const known = routes.findIndex(
    (href, index) =>
      matches(href) ||
      (local[index] !== undefined &&
        matches(confirmationFromFragment(new URL(local[index].url), origin)?.href)),
  );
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
  const navigate = async (): Promise<WindowLike | null> => {
    trace("click-navigate");
    try {
      const navigated = await existing.navigate(target.href);
      if (navigated === null) trace("click-navigate-failed");
      else localTrace?.("click-navigate-ok");
      return navigated;
    } catch {
      trace("click-navigate-failed");
      return null;
    }
  };
  if (sharedConfirmation) {
    const hint = { ...message, attempt: crypto.randomUUID() };
    const sent = deliver(existing, hint);
    let heard = false;
    try {
      if (existing.id !== undefined && broadcast !== undefined)
        heard = await broadcast(existing.id, hint);
    } catch {
      // A failed broadcast is handled like an unanswered one.
    }
    const route = routes[selected];
    if (sent || heard || (selected === known && focused)) {
      trace("click-done");
    } else if (
      route !== null &&
      route !== undefined &&
      selected !== known &&
      existing.id !== undefined
    ) {
      const ids = target.searchParams;
      const key = JSON.stringify([existing.id, ids.get("account"), ids.get("job")]);
      const moved = await joinFallback(key, async () => {
        if ((await observeRoute(currentRoute, existing, origin)) !== route) return false;
        return (await navigate()) !== null;
      });
      trace(moved ? "click-done" : "click-failed");
    } else {
      // An unknown or changed route may now be displaying a form in the same document.
      trace("click-failed");
    }
    return;
  }

  const navigated = selected === known ? existing : await navigate();
  const sent = deliver(navigated ?? existing, message);
  trace(sent || navigated !== null || (await openTarget()) ? "click-done" : "click-failed");
}

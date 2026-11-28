import {
  CONFIRM_NAVIGATION,
  CONFIRM_CLICK_CHANNEL,
  CONFIRM_ROUTE,
  CONFIRM_WAKE,
  confirmationWakeAttempt,
  confirmationTarget,
  parseConfirmQuery,
  sameSharedConfirmation,
} from "./confirm-contract.ts";
import { probeTarget } from "../worker/notification-probe.ts";

declare const RIME_NOTIFICATION_PROBE: boolean;

interface NavigationWorkerContainer extends Pick<
  ServiceWorkerContainer,
  "addEventListener" | "removeEventListener" | "controller"
> {
  getRegistration(
    url: string,
  ): Promise<Pick<ServiceWorkerRegistration, "scope" | "active"> | undefined>;
}

interface ConfirmationNavigationOptions {
  shared?: boolean;
  report?: (valid: boolean, job: string | undefined) => void;
}

async function expectedWorker(
  serviceWorker: NavigationWorkerContainer,
  scope: string,
): Promise<ServiceWorker | null> {
  if (serviceWorker.controller !== null) return serviceWorker.controller;
  const registration = await serviceWorker.getRegistration(scope).catch(() => null);
  // 照会中に制御が始まったら、その時点の controller を優先する。
  return serviceWorker.controller ?? (registration?.scope === scope ? registration.active : null);
}

/** アプリの起動中に確認の通知をタップしたときの遷移を受け取る。 */
// oxlint-disable-next-line eslint/max-lines-per-function -- Route queries and navigation share worker authentication.
export function listenForConfirmationNavigation(
  serviceWorker: NavigationWorkerContainer,
  location: Pick<Location, "origin" | "href" | "assign">,
  { shared = false, report }: ConfirmationNavigationOptions = {},
): () => void {
  const scope = `${location.origin}/`;
  const script = `${scope}service-worker.js`;
  const channel = shared ? new BroadcastChannel(CONFIRM_CLICK_CHANNEL) : undefined;
  let stopped = false;
  let lastAttempt: string | undefined;

  function move(target: URL, data: object): void {
    if (location.href === target.href || (shared && sameSharedConfirmation(location.href, target)))
      return;
    if (shared && "attempt" in data && typeof data.attempt === "string") {
      if (lastAttempt === data.attempt) return;
      lastAttempt = data.attempt;
    }
    location.assign(target.href);
  }

  async function navigate(event: MessageEvent<unknown>): Promise<void> {
    const { data, source, isTrusted } = event;
    if (
      !isTrusted ||
      source === null ||
      data === null ||
      typeof data !== "object" ||
      !("type" in data)
    ) {
      return;
    }
    if (shared && data.type === CONFIRM_ROUTE) {
      const port = event.ports[0];
      if (port === undefined) return;
      try {
        const worker = await expectedWorker(serviceWorker, scope);
        if (!stopped && worker === source && worker.scriptURL === script) {
          const { pathname, search } = new URL(location.href);
          port.postMessage(confirmationTarget(pathname + search, location.origin)?.href ?? scope);
        }
      } finally {
        port.close();
      }
      return;
    }
    if (data.type !== CONFIRM_NAVIGATION || !("url" in data)) return;
    const target =
      confirmationTarget(data.url, location.origin) ??
      (RIME_NOTIFICATION_PROBE ? probeTarget(data.url, location.origin) : null);
    if (target === null) return;
    const worker = await expectedWorker(serviceWorker, scope);
    if (stopped) return;
    const valid = worker === source && worker.scriptURL === script;
    report?.(valid, parseConfirmQuery(target.searchParams)?.jobId);
    if (valid) move(target, data);
  }

  async function wake({ data, origin, isTrusted }: MessageEvent<unknown>): Promise<void> {
    const attempt = confirmationWakeAttempt(data);
    if (!isTrusted || origin !== location.origin || attempt === undefined) return;
    const worker = await expectedWorker(serviceWorker, scope);
    if (stopped || worker?.scriptURL !== script) return;
    const { port1, port2 } = new MessageChannel();
    const timeout = setTimeout(() => {
      port1.close();
    }, 250);
    port1.addEventListener(
      "message",
      (event: MessageEvent<unknown>) => {
        clearTimeout(timeout);
        port1.close();
        const hint = event.data;
        if (
          stopped ||
          hint === null ||
          typeof hint !== "object" ||
          !("type" in hint) ||
          hint.type !== CONFIRM_NAVIGATION ||
          !("attempt" in hint) ||
          hint.attempt !== attempt ||
          !("url" in hint)
        )
          return;
        if (serviceWorker.controller !== null && serviceWorker.controller !== worker) return;
        const target = confirmationTarget(hint.url, location.origin);
        if (target === null) return;
        report?.(true, parseConfirmQuery(target.searchParams)?.jobId);
        move(target, hint);
      },
      { once: true },
    );
    port1.start();
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Request from the registered SW only.
      worker.postMessage({ type: CONFIRM_WAKE, attempt }, [port2]);
    } catch {
      clearTimeout(timeout);
      port1.close();
      port2.close();
    }
  }

  const receive = (event: MessageEvent<unknown>): void => {
    void navigate(event);
  };
  serviceWorker.addEventListener("message", receive);
  channel?.addEventListener("message", (event: MessageEvent<unknown>) => {
    void wake(event);
  });
  return () => {
    stopped = true;
    serviceWorker.removeEventListener("message", receive);
    channel?.close();
  };
}

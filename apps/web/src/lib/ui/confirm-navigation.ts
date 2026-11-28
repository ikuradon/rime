import {
  CONFIRM_NAVIGATION,
  CONFIRM_ROUTE,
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
  let stopped = false;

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
          port.postMessage({
            href: confirmationTarget(pathname + search, location.origin)?.href ?? scope,
            visible: document.visibilityState === "visible",
          });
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
    if (
      valid &&
      location.href !== target.href &&
      !(shared && sameSharedConfirmation(location.href, target))
    )
      location.assign(target.href);
  }

  const receive = (event: MessageEvent<unknown>): void => {
    void navigate(event);
  };
  serviceWorker.addEventListener("message", receive);
  return () => {
    stopped = true;
    serviceWorker.removeEventListener("message", receive);
  };
}

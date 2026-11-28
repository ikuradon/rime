import { CONFIRM_NAVIGATION, confirmationTarget, parseConfirmQuery } from "./confirm-contract.ts";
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

/** アプリの起動中に確認の通知をタップしたときの遷移を受け取る。 */
export function listenForConfirmationNavigation(
  serviceWorker: NavigationWorkerContainer,
  location: Pick<Location, "origin" | "href" | "assign">,
  report?: (valid: boolean, job: string | undefined) => void,
): () => void {
  const scope = `${location.origin}/`;
  const script = `${scope}service-worker.js`;
  let stopped = false;

  async function expectedWorker(): Promise<ServiceWorker | null> {
    if (serviceWorker.controller !== null) return serviceWorker.controller;
    const registration = await serviceWorker.getRegistration(scope).catch(() => null);
    // 照会中に制御が始まったら、その時点の controller を優先する。
    return serviceWorker.controller ?? (registration?.scope === scope ? registration.active : null);
  }

  async function navigate(event: MessageEvent<unknown>): Promise<void> {
    const { data, source, isTrusted } = event;
    if (
      !isTrusted ||
      source === null ||
      data === null ||
      typeof data !== "object" ||
      !("type" in data) ||
      data.type !== CONFIRM_NAVIGATION ||
      !("url" in data)
    ) {
      return;
    }
    const target =
      confirmationTarget(data.url, location.origin) ??
      (RIME_NOTIFICATION_PROBE ? probeTarget(data.url, location.origin) : null);
    if (target === null) return;
    const worker = await expectedWorker();
    if (stopped) return;
    const valid = worker === source && worker.scriptURL === script;
    report?.(valid, parseConfirmQuery(target.searchParams)?.jobId);
    if (valid && location.href !== target.href) location.assign(target.href);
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

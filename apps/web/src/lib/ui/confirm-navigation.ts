import { landingRoute } from "./confirmation-diagnostics.ts";
import type { WorkerDiagnostics } from "../worker/diagnostics.ts";
import { clientTarget } from "./client-link.ts";
import { confirmationFromFragment } from "./confirm-fragment.ts";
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
  pendingLanding?: () => URL | undefined;
  diagnostics?: Pick<WorkerDiagnostics, "local">;
  report?: (valid: boolean, job: string | undefined) => void;
  /** The tap that app.html kept, from the controller of that time. It opens in the document that has just started. */
  held?: { tap: MessageEvent<unknown>; open: (target: URL) => void };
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

/** Track same-document navigation without exposing the page's actual URL to the worker. */
function observeHistory(location: Pick<Location, "href">) {
  const documentId = crypto.randomUUID();
  let href = location.href;
  let revision = 0;
  const advance = (): void => {
    if (href === location.href) return;
    href = location.href;
    revision += 1;
  };
  const stamp = (): string => {
    advance();
    return `rime-route=${documentId}:${revision}`;
  };
  if (typeof window === "undefined") return { stamp, stop() {} };
  const history = window.history;
  // oxlint-disable-next-line typescript/unbound-method -- The wrapper forwards the original receiver.
  const { pushState, replaceState } = history;
  // SvelteKit commits goto and replaceState via these methods. Native traversals use popstate.
  const track = (write: History["pushState"]): History["pushState"] =>
    function (this: History, ...args) {
      write.apply(this, args);
      advance();
    };
  const push = track(pushState);
  const replace = track(replaceState);
  history.pushState = push;
  history.replaceState = replace;
  window.addEventListener("popstate", advance);
  window.addEventListener("hashchange", advance);
  return {
    stamp,
    stop() {
      if (history.pushState === push) history.pushState = pushState;
      if (history.replaceState === replace) history.replaceState = replaceState;
      window.removeEventListener("popstate", advance);
      window.removeEventListener("hashchange", advance);
    },
  };
}

/** アプリの起動中に確認の通知をタップしたときの遷移を受け取る。 */
// oxlint-disable-next-line eslint/max-lines-per-function -- Route queries and navigation share worker authentication.
export function listenForConfirmationNavigation(
  serviceWorker: NavigationWorkerContainer,
  location: Pick<Location, "origin" | "href" | "assign">,
  { shared = false, pendingLanding, report, diagnostics, held }: ConfirmationNavigationOptions = {},
): () => void {
  const scope = `${location.origin}/`;
  const script = `${scope}service-worker.js`;
  const channel = shared ? new BroadcastChannel(CONFIRM_CLICK_CHANNEL) : undefined;
  const history = shared ? observeHistory(location) : undefined;
  let stopped = false;
  let lastAttempt: string | undefined;

  function move(target: URL, data: object): void {
    const pending =
      pendingLanding?.() ?? confirmationFromFragment(new URL(location.href), location.origin);
    if (
      [location.href, pending?.href].some(
        (href) =>
          href === target.href ||
          (shared && href !== undefined && sameSharedConfirmation(href, target)),
      )
    )
      return;
    if (shared && "attempt" in data && typeof data.attempt === "string") {
      if (lastAttempt === data.attempt) return;
      lastAttempt = data.attempt;
    }
    const job = parseConfirmQuery(target.searchParams)?.jobId;
    const details = {
      source: "worker",
      route: landingRoute(new URL(location.href).pathname),
      ...(job !== undefined && { job }),
    } as const;
    if (job !== undefined) diagnostics?.local("confirmation-route-requested", details);
    try {
      if (data === held?.tap.data) held.open(target);
      else location.assign(target.href);
    } catch (error) {
      if (job !== undefined) diagnostics?.local("confirmation-route-failed", details);
      throw error;
    }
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
    if (history !== undefined && data.type === CONFIRM_ROUTE) {
      const port = event.ports[0];
      if (port === undefined) return;
      try {
        const worker = await expectedWorker(serviceWorker, scope);
        if (!stopped && worker === source && worker.scriptURL === script) {
          const { pathname, search } = new URL(location.href);
          const route =
            pendingLanding?.()?.href ??
            confirmationFromFragment(new URL(location.href), location.origin)?.href ??
            confirmationTarget(pathname + search, location.origin)?.href ??
            scope;
          // The existing reply is an absolute URL string. Its fragment carries only the version.
          port.postMessage(`${route}#${history.stamp()}`);
        }
      } finally {
        port.close();
      }
      return;
    }
    if (data.type !== CONFIRM_NAVIGATION || !("url" in data)) return;
    const target =
      confirmationTarget(data.url, location.origin) ??
      clientTarget(data.url, location.origin) ??
      (RIME_NOTIFICATION_PROBE ? probeTarget(data.url, location.origin) : null);
    if (target === null) return;
    const worker = await expectedWorker(serviceWorker, scope);
    if (stopped) return;
    const valid = (worker === source || data === held?.tap.data) && worker?.scriptURL === script;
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
  if (held !== undefined) receive(held.tap);
  channel?.addEventListener("message", (event: MessageEvent<unknown>) => {
    void wake(event);
  });
  return () => {
    stopped = true;
    serviceWorker.removeEventListener("message", receive);
    channel?.close();
    history?.stop();
  };
}

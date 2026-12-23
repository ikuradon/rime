/**
 * t521: the page's part in replacing the service worker. A new worker calls `skipWaiting` while it installs; the
 * browser then ends the old one as soon as it is idle and activates the new one. In Chromium (seen in 159) an event
 * that reaches the old worker while it is being ended starts it again and drops that intention: the new worker stays
 * `installed` until the old one has been idle for 30 s, or for 5 minutes at most. A page that writes to its worker
 * every 30 s keeps it there for the 5 minutes. So the page (1) sends nothing of its own to a worker that is being
 * replaced and (2) lets the new worker call `skipWaiting` again. Chromium acts only on the first such call after the
 * installation, so it is made once, when the old worker has had time to start and to become idle again.
 */
export const TAKE_OVER = "rime.take-over";
const SETTLE_MS = 3000;

type Workers = Pick<ServiceWorkerRegistration, "installing" | "waiting">;

/** True while a newer worker is installing or waiting. `controllerchange` tells when it has taken over. */
export function replacing(registration: Workers | undefined): boolean {
  return (registration?.installing ?? registration?.waiting ?? null) !== null;
}

/**
 * Register the app's worker and see its updates through: a new worker that still waits after a moment is asked to take
 * over, because an event of any origin (a push, another window) can have held it up.
 */
export function workerUpdates(container: ServiceWorkerContainer) {
  let registration: ServiceWorkerRegistration | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const follow = (worker: ServiceWorker | null): void => {
    const installed = (): void => {
      if (stopped || worker?.state !== "installed") return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- the app's own worker
        if (worker.state === "installed") worker.postMessage(TAKE_OVER);
      }, SETTLE_MS);
    };
    worker?.addEventListener("statechange", installed);
    installed();
  };
  const found = (): void => {
    follow(registration?.installing ?? null);
  };
  return {
    async register(this: void): Promise<void> {
      try {
        const registered = await container.register("/service-worker.js", { type: "module" });
        if (stopped) return;
        registration = registered;
        registered.addEventListener("updatefound", found);
        follow(registered.installing ?? registered.waiting);
      } catch {
        // The next start of the app registers again.
      }
    },
    replacing: (): boolean => replacing(registration),
    stop(): void {
      stopped = true;
      clearTimeout(timer);
      registration?.removeEventListener("updatefound", found);
    },
  };
}

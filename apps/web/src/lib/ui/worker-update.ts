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
 * Ask a new worker that still waits a moment after its installation to take over: an event of any origin (a push,
 * another window) can have held it up.
 */
function finish(worker: ServiceWorker | null, signal: AbortSignal): void {
  const installed = (): void => {
    if (worker?.state !== "installed") return;
    setTimeout(() => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- the app's own worker
      if (!signal.aborted && worker.state === "installed") worker.postMessage(TAKE_OVER);
    }, SETTLE_MS);
  };
  worker?.addEventListener("statechange", installed, { signal });
  installed();
}

/** Register the app's worker, see its updates through, and send it the page's own messages. */
export function workerUpdates(container: ServiceWorkerContainer) {
  const stopped = new AbortController();
  const { signal } = stopped;
  return {
    async register(this: void): Promise<void> {
      try {
        const registration = await container.register("/service-worker.js", { type: "module" });
        if (signal.aborted) return;
        const found = (): void => {
          finish(registration.installing, signal);
        };
        registration.addEventListener("updatefound", found, { signal });
        finish(registration.installing ?? registration.waiting, signal);
      } catch {
        // The next start of the app registers again.
      }
    },
    /**
     * t548: look for a new worker now, as the load of a page does. The browser compares the script and installs a
     * changed one, and `register` sees it through. Silent without network.
     */
    async ask(this: void): Promise<void> {
      try {
        const registration = await container.getRegistration();
        if (!signal.aborted && !replacing(registration)) await registration?.update();
      } catch {
        // The next question or the next start of the app.
      }
    },
    /**
     * Send a message of the page's own to the controlling worker, unless a newer one is about to replace it. The browser
     * is asked each time: at the start of a page a worker can already wait before `register` has answered.
     */
    async tell(message: string): Promise<void> {
      try {
        if (replacing(await container.getRegistration()) || signal.aborted) return;
      } catch {
        // Not known: send as if there were no update.
      }
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- the app's own worker
      container.controller?.postMessage(message);
    },
    stop(): void {
      stopped.abort();
    },
  };
}

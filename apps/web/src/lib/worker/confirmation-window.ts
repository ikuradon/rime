import { CONFIRM_ROUTE, confirmUrl, sameSharedConfirmation } from "../ui/confirm-contract.ts";

const ROUTE_LOOKUP_MS = 250;

interface NotificationWindows {
  matchAll(options: { type: "window" }): Promise<
    readonly {
      visibilityState: WindowClient["visibilityState"];
      postMessage(message: unknown, transfer: Transferable[]): void;
    }[]
  >;
}

/** WindowClient.url can be stale. Suppress a notice only on a reply from a visible window. */
export async function hasVisibleConfirmation(
  clients: NotificationWindows,
  origin: string,
  account: string,
  job: string,
): Promise<boolean> {
  // Only the two IDs participate in comparison; the target still needs a valid query.
  const target = new URL(confirmUrl(account, job, 1), origin);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
    }, ROUTE_LOOKUP_MS);
  });
  try {
    return await Promise.race([
      clients.matchAll({ type: "window" }).then((windows) => {
        const visible = windows.filter((client) => client.visibilityState === "visible");
        return new Promise<boolean>((resolve) => {
          let remaining = visible.length;
          if (remaining === 0) resolve(false);
          const finished = (route?: string) => {
            if (route !== undefined && sameSharedConfirmation(route, target)) resolve(true);
            else if (--remaining === 0) resolve(false);
          };
          for (const client of visible) {
            void currentConfirmationRoute(client).then(finished, () => {
              finished();
            });
          }
        });
      }),
      timeout,
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** WindowClient.url describes the document load and can lag behind SvelteKit navigation. */
export async function currentConfirmationRoute(client: {
  postMessage(message: unknown, transfer: Transferable[]): void;
}): Promise<string | undefined> {
  const { port1, port2 } = new MessageChannel();
  const response = Promise.withResolvers<string | null>();
  const timeout = setTimeout(() => {
    response.resolve(null);
  }, ROUTE_LOOKUP_MS);
  port1.addEventListener(
    "message",
    (event: MessageEvent<unknown>) => {
      const data = event.data;
      response.resolve(typeof data === "string" && URL.canParse(data) ? data : null);
    },
    { once: true },
  );
  port1.start();
  try {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- WindowClient receives a private reply port.
    client.postMessage({ type: CONFIRM_ROUTE }, [port2]);
    return (await response.promise) ?? undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
    port1.close();
    port2.close();
  }
}

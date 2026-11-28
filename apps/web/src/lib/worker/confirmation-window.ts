import { CONFIRM_ROUTE } from "../ui/confirm-contract.ts";

/** WindowClient.url describes the document load and can lag behind SvelteKit navigation. */
export async function currentConfirmationRoute(client: {
  postMessage(message: unknown, transfer: Transferable[]): void;
}): Promise<string | undefined> {
  const { port1, port2 } = new MessageChannel();
  const response = Promise.withResolvers<string | null>();
  const timeout = setTimeout(() => {
    response.resolve(null);
  }, 250);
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

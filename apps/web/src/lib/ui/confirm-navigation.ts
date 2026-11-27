import { CONFIRM_NAVIGATION, confirmationTarget } from "./confirm-contract.ts";

/** アプリの起動中に確認の通知をタップしたときの遷移を受け取る。 */
export function listenForConfirmationNavigation(
  serviceWorker: Pick<ServiceWorkerContainer, "addEventListener" | "removeEventListener">,
  location: Pick<Location, "origin" | "href" | "assign">,
): () => void {
  function navigate(event: MessageEvent<unknown>): void {
    const { data } = event;
    if (
      data === null ||
      typeof data !== "object" ||
      !("type" in data) ||
      data.type !== CONFIRM_NAVIGATION ||
      !("url" in data)
    ) {
      return;
    }
    const target = confirmationTarget(data.url, location.origin);
    if (target !== null && location.href !== target.href) location.assign(target.href);
  }

  serviceWorker.addEventListener("message", navigate);
  return () => {
    serviceWorker.removeEventListener("message", navigate);
  };
}

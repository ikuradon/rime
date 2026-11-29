import { confirmationFromFragment } from "./confirm-fragment.ts";
import { probeFromFragment } from "../worker/notification-probe.ts";

declare const RIME_NOTIFICATION_PROBE: boolean;

export function listenForNotificationLanding(
  window: Pick<Window, "location" | "history" | "addEventListener" | "removeEventListener">,
  navigate: (target: URL) => void,
  reportProbe?: (id: string, source: "load" | "hashchange") => void,
): () => void {
  const consume = (source: "load" | "hashchange"): void => {
    const url = new URL(window.location.href);
    const probe = RIME_NOTIFICATION_PROBE ? probeFromFragment(url, window.location.origin) : null;
    if (
      !url.hash.startsWith("#approve&") &&
      !(RIME_NOTIFICATION_PROBE && url.hash.startsWith("#probe="))
    )
      return;
    const target = confirmationFromFragment(url, window.location.origin);
    url.hash = "";
    // Preserve Kit's history metadata and consume before starting asynchronous navigation.
    window.history.replaceState(window.history.state, "", url);
    if (target !== null) navigate(target);
    if (RIME_NOTIFICATION_PROBE && probe !== null) {
      reportProbe?.(probe, source);
      navigate(new URL("/diagnostics?tap=1", url.origin));
    }
  };
  const changed = () => {
    consume("hashchange");
  };
  // At startup a new document has the URL already. On restoration pageshow can run before hashchange.
  window.addEventListener("hashchange", changed);
  window.addEventListener("pageshow", changed);
  consume("load");
  return () => {
    window.removeEventListener("hashchange", changed);
    window.removeEventListener("pageshow", changed);
  };
}

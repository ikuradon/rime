import { confirmationFromFragment } from "./confirm-fragment.ts";
import { confirmationJob, landingRoute } from "./confirmation-diagnostics.ts";
import type { WorkerDiagnostics } from "../worker/diagnostics.ts";
import { probeFromFragment } from "../worker/notification-probe.ts";

declare const RIME_NOTIFICATION_PROBE: boolean;

export function listenForNotificationLanding(
  window: Pick<Window, "location" | "history" | "addEventListener" | "removeEventListener">,
  navigate: (target: URL) => void,
  reportProbe?: (id: string, source: "load" | "hashchange") => void,
  diagnostics?: Pick<WorkerDiagnostics, "local">,
): () => void {
  const consume = (source: "load" | "hashchange" | "pageshow"): void => {
    const url = new URL(window.location.href);
    const probe = RIME_NOTIFICATION_PROBE ? probeFromFragment(url, window.location.origin) : null;
    const approval = url.hash.startsWith("#approve&");
    if (!approval && !(RIME_NOTIFICATION_PROBE && url.hash.startsWith("#probe="))) return;
    const target = confirmationFromFragment(url, window.location.origin);
    url.hash = "";
    // Preserve Kit's history metadata and consume before starting asynchronous navigation.
    window.history.replaceState(window.history.state, "", url);
    if (approval && diagnostics !== undefined)
      reportApproval(diagnostics, url, window.location.origin, source, target);
    if (target !== null) navigate(target);
    if (RIME_NOTIFICATION_PROBE && probe !== null) {
      reportProbe?.(probe, source === "load" ? "load" : "hashchange");
      navigate(new URL("/diagnostics?tap=1", url.origin));
    }
  };
  const changed = () => {
    consume("hashchange");
  };
  // At startup a new document has the URL already. On restoration pageshow can run before hashchange.
  window.addEventListener("hashchange", changed);
  const restored = () => {
    consume("pageshow");
  };
  window.addEventListener("pageshow", restored);
  consume("load");
  return () => {
    window.removeEventListener("hashchange", changed);
    window.removeEventListener("pageshow", restored);
  };
}

function rejection(url: URL, origin: string): "origin" | "path" | "search" | "query" {
  if (url.origin !== origin || url.username !== "" || url.password !== "") return "origin";
  if (url.pathname !== "/") return "path";
  return url.search === "" ? "query" : "search";
}

function reportApproval(
  diagnostics: Pick<WorkerDiagnostics, "local">,
  url: URL,
  origin: string,
  source: "load" | "hashchange" | "pageshow",
  target: URL | null,
): void {
  const route = landingRoute(url.pathname);
  if (target === null) {
    diagnostics.local("approval-anchor-rejected", {
      source,
      route,
      result: rejection(url, origin),
    });
  } else {
    const job = confirmationJob(target);
    diagnostics.local("approval-anchor-accepted", {
      source,
      route,
      ...(job !== undefined && { job }),
    });
  }
}

/**
 * t511 (F20): a diagnostics row when the page's build, notification permission or push subscription changes. It only
 * reads (nothing is asked or subscribed) and records whether a subscription exists, never its endpoint or keys.
 * The push service is asked only while notifications are granted, the one state in which the app itself asks at
 * startup: the call must not be a new way for a page to stop (Linux WebKit without a push service blocks in it).
 */
import { buildId } from "../storage/index.ts";
import type { DiagnosticFields, WorkerDiagnostics } from "../worker/diagnostics.ts";

export const APP_STATE_KEY = "rime.app-state";

type State = Pick<DiagnosticFields, "permission" | "subscription">;

async function pushState(): Promise<State> {
  const permission = "Notification" in globalThis ? Notification.permission : "unsupported";
  if (permission !== "granted") return { permission };
  const registration = await navigator.serviceWorker?.getRegistration();
  const manager = registration?.pushManager;
  if (manager === undefined) return { permission, subscription: "unsupported" };
  const subscription = (await manager.getSubscription()) === null ? "absent" : "present";
  return { permission, subscription };
}

let checking = false;

/** Compare with what was last recorded (also in an earlier start of the app) and record a change. */
export async function recordAppState(
  diagnostics: Pick<WorkerDiagnostics, "localAcknowledged">,
): Promise<void> {
  if (checking) return;
  checking = true;
  try {
    const build = buildId();
    const state = { ...(await pushState()), ...(build !== undefined && { build }) };
    const value = `${state.build ?? "-"} ${state.permission} ${state.subscription ?? "-"}`;
    if (globalThis.localStorage.getItem(APP_STATE_KEY) === value) return;
    // Remembered only once the row is stored: a failed write is tried again at the next check.
    if (await diagnostics.localAcknowledged("app-state", state))
      globalThis.localStorage.setItem(APP_STATE_KEY, value);
  } catch {
    // Diagnostics only.
  } finally {
    checking = false;
  }
}

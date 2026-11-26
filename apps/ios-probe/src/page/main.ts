// Page of the iOS probe: sets the test values, subscribes to Web Push and shows what
// the Service Worker and the server recorded.

import { clearAll, openProbeDb, resultList, resultPut } from "../shared/idb.ts";
import type { StoredResult } from "../shared/idb.ts";
import { isLogEntry } from "../shared/guards.ts";
import { renderLog, resultBlock } from "./render.ts";
import { idbStore, runProbe, writeTestValues } from "../shared/probe.ts";
import type { LogEntry, ProbeResult } from "../shared/types.ts";

function byId(id: string): HTMLElement {
  const el = document.querySelector(`#${id}`);
  if (el === null) {
    throw new Error(`missing #${id}`);
  }
  if (!(el instanceof HTMLElement)) {
    throw new TypeError(`#${id} is not an HTML element`);
  }
  return el;
}

const TOKEN_STORE = "rime-probe-token";
// The server hands out a URL with ?t=<token>; keep it for later loads without it.
const TOKEN = ((): string => {
  const fromUrl = new URLSearchParams(location.search).get("t");
  if (fromUrl !== null) {
    localStorage.setItem(TOKEN_STORE, fromUrl);
  }
  return fromUrl ?? localStorage.getItem(TOKEN_STORE) ?? "";
})();

function apiFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("x-probe-token", TOKEN);
  return fetch(path, { ...init, headers });
}

const envEl = byId("env");
const statusEl = byId("status");
const logEl = byId("log");
const localEl = byId("local");

let statusLines: string[] = [];
function status(line: string): void {
  statusLines = [`${new Date().toLocaleTimeString()} ${line}`, ...statusLines].slice(0, 12);
  statusEl.textContent = statusLines.join("\n");
}

function base64UrlToBytes(text: string): Uint8Array<ArrayBuffer> {
  const padded = text
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .padEnd(Math.ceil(text.length / 4) * 4, "=");
  const bin = atob(padded);
  return Uint8Array.from(bin, (c) => c.codePointAt(0) ?? 0);
}

function toBase64Url(buffer: ArrayBuffer): string {
  return btoa(String.fromCodePoint(...new Uint8Array(buffer)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

function describeEnvironment(): string {
  const standalone =
    matchMedia("(display-mode: standalone)").matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return [
    `secure context: ${String(isSecureContext)}`,
    `standalone (added to Home Screen): ${String(standalone)}`,
    `serviceWorker: ${String("serviceWorker" in navigator)}`,
    `PushManager: ${String("PushManager" in window)}`,
    `Notification permission: ${"Notification" in window ? Notification.permission : "n/a"}`,
    `indexedDB: ${String("indexedDB" in window)}`,
    `user agent: ${navigator.userAgent}`,
  ].join("\n");
}

async function registration(): Promise<ServiceWorkerRegistration> {
  await navigator.serviceWorker.register(`/sw.js?t=${encodeURIComponent(TOKEN)}`, { scope: "/" });
  return navigator.serviceWorker.ready;
}

async function refreshEnv(): Promise<void> {
  let sub = "n/a";
  if ("serviceWorker" in navigator) {
    const reg = await navigator.serviceWorker.getRegistration();
    const s = await reg?.pushManager.getSubscription();
    sub = s === null || s === undefined ? "none" : "subscribed";
  }
  envEl.textContent = `${describeEnvironment()}\npush subscription: ${sub}`;
}

async function refreshLog(): Promise<void> {
  try {
    const res = await apiFetch("/api/log");
    const v: unknown = await res.json();
    const items: unknown[] = Array.isArray(v) ? v : [];
    renderLog(
      logEl,
      items.filter((item): item is LogEntry => isLogEntry(item)),
    );
  } catch (error: unknown) {
    logEl.textContent = `could not load the server log: ${String(error)}`;
  }
}

async function refreshLocal(): Promise<void> {
  localEl.replaceChildren();
  try {
    const db = await openProbeDb();
    const all = await resultList(db);
    db.close();
    for (const s of all.toSorted((a, b) => b.result.startedAt - a.result.startedAt)) {
      localEl.append(resultBlock(s.result, `${s.key} (${s.sent ? "sent" : "NOT sent"})`));
    }
    if (all.length === 0) {
      localEl.textContent = "none yet";
    }
  } catch (error: unknown) {
    localEl.textContent = `could not read IndexedDB: ${String(error)}`;
  }
}

async function postResult(result: ProbeResult, late: boolean): Promise<boolean> {
  const res = await apiFetch("/api/report", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ event: "result", result, late }),
  });
  return res.ok;
}

async function setup(): Promise<void> {
  const db = await openProbeDb();
  await clearAll(db);
  await writeTestValues(db);
  db.close();
  status("wrote plain value, AES-GCM (non-extractable) key and encrypted value");
}

async function subscribe(): Promise<void> {
  // Must run from a tap: iOS only asks for the permission on a user gesture.
  const permission = await Notification.requestPermission();
  status(`notification permission: ${permission}`);
  if (permission !== "granted") {
    return;
  }
  const reg = await registration();
  const config: unknown = await (await apiFetch("/api/config")).json();
  if (
    typeof config !== "object" ||
    config === null ||
    !("vapidPublicKey" in config) ||
    typeof config.vapidPublicKey !== "string"
  ) {
    throw new Error("bad /api/config response");
  }
  const serverKey = base64UrlToBytes(config.vapidPublicKey);
  let existing = await reg.pushManager.getSubscription();
  const existingKey = existing?.options.applicationServerKey;
  if (
    existing !== null &&
    (existingKey === undefined ||
      existingKey === null ||
      toBase64Url(existingKey) !== config.vapidPublicKey)
  ) {
    // The server's VAPID key changed (e.g. .data/ was deleted): the old one is dead.
    await existing.unsubscribe();
    existing = null;
  }
  const sub =
    existing ??
    (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: serverKey }));
  const res = await apiFetch("/api/subscribe", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ subscription: sub.toJSON(), userAgent: navigator.userAgent }),
  });
  status(
    res.ok ? "subscribed; server has the subscription" : `server refused: ${String(res.status)}`,
  );
}

async function runHere(): Promise<void> {
  const pushId = `page-${String(Date.now())}`;
  const result = await runProbe({
    pushId,
    sentAt: null,
    source: "page",
    visibility: document.visibilityState,
    store: idbStore(),
  });
  const db = await openProbeDb();
  let sent = false;
  try {
    sent = await postResult(result, false);
  } catch {
    // Stays unsent; "Resend unsent results" retries it.
  }
  await resultPut(db, { key: `${pushId}:page`, result, sent });
  db.close();
  status(
    `page probe done: ${result.failedStage === null ? "all ok" : `failed at ${result.failedStage}`}`,
  );
}

async function flush(): Promise<void> {
  const db = await openProbeDb();
  const all = await resultList(db);
  const resent = await Promise.all(
    all
      .filter((r: StoredResult) => !r.sent)
      .map(async (s) => {
        try {
          if (await postResult(s.result, true)) {
            await resultPut(db, { ...s, sent: true });
            return 1;
          }
        } catch {
          // Still offline; leave it for the next tap.
        }
        return 0;
      }),
  );
  db.close();
  status(`resent ${String(resent.reduce((a: number, b) => a + b, 0))} result(s)`);
}

async function refreshAll(): Promise<void> {
  await Promise.all([refreshEnv(), refreshLog(), refreshLocal()]);
}

function wire(id: string, action: () => Promise<void>): void {
  byId(id).addEventListener("click", () => {
    action()
      .catch((error: unknown) => {
        status(
          `error: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
        );
      })
      .finally(() => {
        void refreshAll();
      });
  });
}

wire("btn-setup", setup);
wire("btn-subscribe", subscribe);
wire("btn-run", runHere);
wire("btn-flush", flush);
wire("btn-refresh", refreshAll);

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", () => {
    void refreshAll();
  });
}

await refreshAll();
if ("serviceWorker" in navigator) {
  try {
    await registration();
  } catch (error: unknown) {
    status(`service worker registration failed: ${String(error)}`);
  }
  await refreshAll();
}
setInterval(() => {
  if (document.visibilityState === "visible") {
    void refreshAll();
  }
}, 4000);

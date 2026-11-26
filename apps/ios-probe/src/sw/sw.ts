// Service Worker of the iOS probe. On a push it runs the probe, posts the result to
// the server, stores it in IndexedDB and always shows a notification (iOS revokes the
// subscription of a site that receives pushes without showing anything).

/// <reference lib="webworker" />

import { openProbeDb, resultPut } from "../shared/idb.ts";
import { idbStore, runProbe } from "../shared/probe.ts";
import type { ProbeResult, PushPayload, ReportBody } from "../shared/types.ts";

declare const self: ServiceWorkerGlobalScope;

function isPushPayload(v: unknown): v is PushPayload {
  return (
    typeof v === "object" &&
    v !== null &&
    "pushId" in v &&
    "sentAt" in v &&
    typeof v.pushId === "string" &&
    typeof v.sentAt === "number"
  );
}

function parsePayload(event: PushEvent): PushPayload {
  try {
    const v: unknown = event.data?.json();
    if (isPushPayload(v)) {
      return v;
    }
  } catch {
    // Fall through: the payload was missing or not JSON.
  }
  return { pushId: `unknown-${String(Date.now())}`, sentAt: Date.now() };
}

async function report(body: ReportBody): Promise<boolean> {
  try {
    const res = await fetch("/api/report", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      keepalive: true,
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function visibleClients(): Promise<string> {
  const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const visible = all.filter((c) => c.visibilityState === "visible").length;
  return `${String(visible)} visible of ${String(all.length)} window clients`;
}

function summary(result: ProbeResult, posted: boolean): string {
  const ok = result.stages.filter((s) => s.status === "ok").length;
  const head = result.failedStage === null ? "all stages ok" : `failed at ${result.failedStage}`;
  return `${head} (${String(ok)}/${String(result.stages.length)}), ${String(Math.round(result.totalMs))} ms, ${posted ? "reported" : "NOT reported"}`;
}

async function handlePush(event: PushEvent): Promise<void> {
  const payload = parsePayload(event);
  const visibility = await visibleClients();
  // Tell the server straight away that the push arrived, in case the rest dies.
  const received = report({ event: "received", pushId: payload.pushId, sentAt: payload.sentAt });

  let result: ProbeResult | null = null;
  let posted = false;
  let body = "probe crashed before it produced a result";
  try {
    result = await runProbe({
      pushId: payload.pushId,
      sentAt: payload.sentAt,
      source: "sw",
      visibility,
      store: idbStore(),
    });
    await received;
    posted = await report({ event: "result", result, late: false });
    body = summary(result, posted);
  } finally {
    // Show the notification first: it is what keeps the subscription alive.
    await self.registration.showNotification("Rime probe", {
      body,
      tag: payload.pushId,
    });
  }

  // Keep a local copy for the page (also the retry source when the post failed).
  if (result !== null) {
    try {
      const db = await openProbeDb();
      await resultPut(db, { key: `${payload.pushId}:sw`, result, sent: posted });
      db.close();
    } catch {
      // IndexedDB may be unreadable while locked; the server log still has the result.
    }
  }
  for (const client of await self.clients.matchAll({ type: "window" })) {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Client.postMessage has no targetOrigin
    client.postMessage({ type: "probe-result", pushId: payload.pushId });
  }
}

self.addEventListener("install", () => {
  void self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  event.waitUntil(handlePush(event));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(self.clients.openWindow("/"));
});

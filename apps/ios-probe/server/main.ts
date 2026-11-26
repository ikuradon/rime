// Probe server: serves the built page (dist/) and takes subscriptions and reports.
// Start it with `pnpm --filter @rime/ios-probe serve`.

import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import { out, err } from "./out.ts";
import { APP_DIR, appendLog, loadVapid, readLog, saveSubscription } from "./store.ts";
import type { LogEntry } from "../src/shared/types.ts";
import { parseReport, parseSubscribe } from "./validate.ts";

const DIST = join(APP_DIR, "dist");
const MAX_BODY = 256 * 1024;

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
  ".json": "application/json",
};

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    if (!Buffer.isBuffer(chunk)) {
      throw new TypeError("unexpected body chunk");
    }
    size += chunk.length;
    if (size > MAX_BODY) {
      throw new Error("body too large");
    }
    chunks.push(chunk);
  }
  const v: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  return v;
}

function record(entry: Omit<LogEntry, "at">): void {
  const full = appendLog(entry);
  out(describe(full.kind, full.message));
}

async function subscribe(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = parseSubscribe(await readJson(req));
  if (body === null) {
    json(res, 400, { error: "bad subscription" });
    return;
  }
  saveSubscription({ ...body.subscription, userAgent: body.userAgent, subscribedAt: Date.now() });
  record({
    kind: "subscribed",
    pushId: null,
    message: `push service ${new URL(body.subscription.endpoint).host}; ${body.userAgent}`,
    result: null,
  });
  json(res, 200, { ok: true });
}

async function report(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = parseReport(await readJson(req));
  if (body === null) {
    json(res, 400, { error: "bad report" });
    return;
  }
  if (body.event === "received") {
    record({
      kind: "sw-received",
      pushId: body.pushId,
      message: `Service Worker got push ${body.pushId}`,
      result: null,
    });
  } else {
    const { result } = body;
    record({
      kind: body.late ? "result-late" : "result",
      pushId: result.pushId,
      message:
        result.failedStage === null
          ? `${result.source}: all stages ok in ${result.totalMs.toFixed(1)} ms`
          : `${result.source}: failed at ${result.failedStage}`,
      result,
    });
  }
  json(res, 200, { ok: true });
}

async function api(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  if (req.method === "GET" && path === "/api/config") {
    json(res, 200, { vapidPublicKey: loadVapid().publicKey });
  } else if (req.method === "GET" && path === "/api/log") {
    json(res, 200, readLog().slice(-200));
  } else if (req.method === "POST" && path === "/api/subscribe") {
    await subscribe(req, res);
  } else if (req.method === "POST" && path === "/api/report") {
    await report(req, res);
  } else {
    json(res, 404, { error: "not found" });
  }
}

function describe(kind: string, message: string): string {
  return `${new Date().toISOString()} ${kind}: ${message}`;
}

async function serveStatic(res: ServerResponse, path: string): Promise<void> {
  const rel = normalize(path === "/" ? "/index.html" : path);
  if (rel.includes("..")) {
    res.writeHead(400).end();
    return;
  }
  try {
    const data = await readFile(join(DIST, rel));
    const headers: Record<string, string> = {
      "content-type": TYPES[extname(rel)] ?? "application/octet-stream",
      // Always fetch fresh: this is a test page that changes while debugging.
      "cache-control": "no-cache",
    };
    if (rel === "/sw.js") {
      headers["service-worker-allowed"] = "/";
    }
    res.writeHead(200, headers).end(data);
  } catch {
    res.writeHead(404).end("not found (did you run the build?)");
  }
}

const server = createServer((req, res) => {
  const path = new URL(req.url ?? "/", "http://localhost").pathname;
  const run = path.startsWith("/api/") ? api(req, res, path) : serveStatic(res, path);
  run.catch((error: unknown) => {
    err(String(error));
    if (!res.headersSent) {
      json(res, 500, { error: "server error" });
    }
  });
});

const host = process.env["RIME_PROBE_HOST"] ?? "127.0.0.1";
const port = Number(process.env["RIME_PROBE_PORT"] ?? "8787");
server.listen(port, host, () => {
  out(`rime ios-probe listening on http://${host}:${String(port)}`);
});

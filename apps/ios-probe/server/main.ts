// Probe server: serves the built page (dist/) and takes subscriptions and reports.
// Start it with `pnpm --filter @rime/ios-probe serve`.
//
// Everything except icons and the bundled JS needs the access token (.data/token.txt,
// printed at start): the page, the manifest, sw.js and all of /api. It is passed as `?t=` in the URL or as
// the `x-probe-token` header. Icons and the bundled JS are public and hold nothing.

import { timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join } from "node:path";
import { api, json } from "./api.ts";
import { err, out } from "./out.ts";
import { isPublicPath, parseTarget } from "./paths.ts";
import type { Target } from "./paths.ts";
import { APP_DIR, loadToken } from "./store.ts";

const DIST = join(APP_DIR, "dist");
const TOKEN = loadToken();

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
  ".json": "application/json",
};

function authorized(req: IncomingMessage, target: Target): boolean {
  const header = req.headers["x-probe-token"];
  const given = target.query.get("t") ?? (typeof header === "string" ? header : "");
  const a = Buffer.from(given);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The manifest and index.html carry the token so the Home Screen icon keeps it. */
function withToken(path: string, data: Buffer): Buffer {
  const text = data.toString("utf8");
  if (path === "/manifest.webmanifest") {
    return Buffer.from(text.replace('"start_url": "/"', `"start_url": "/?t=${TOKEN}"`));
  }
  if (path === "/index.html") {
    return Buffer.from(
      text.replace('href="/manifest.webmanifest"', `href="/manifest.webmanifest?t=${TOKEN}"`),
    );
  }
  return data;
}

async function serveStatic(res: ServerResponse, path: string): Promise<void> {
  try {
    const data = withToken(path, await readFile(join(DIST, path)));
    const headers: Record<string, string> = {
      "content-type": TYPES[extname(path)] ?? "application/octet-stream",
      // Always fetch fresh: this is a test page that changes while debugging.
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    };
    if (path === "/sw.js") {
      headers["service-worker-allowed"] = "/";
    }
    res.writeHead(200, headers).end(data);
  } catch {
    res.writeHead(404).end("not found (did you run the build?)");
  }
}

function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const target = parseTarget(req.url ?? "");
  if (target === null) {
    json(res, 400, { error: "bad request target" });
    return Promise.resolve();
  }
  const { path } = target;
  // Default deny: only icons and the bundled JS are served without the token.
  if (!isPublicPath(path) && !authorized(req, target)) {
    json(res, 403, { error: "missing or wrong token (open the URL printed by the server)" });
    return Promise.resolve();
  }
  return path.startsWith("/api/") ? api(req, res, path) : serveStatic(res, path);
}

const server = createServer((req, res) => {
  handle(req, res).catch((error: unknown) => {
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
  out(`open (add the tunnel's https origin in front for the iPhone):`);
  out(`  http://${host}:${String(port)}/?t=${TOKEN}`);
});

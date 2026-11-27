// 試験用の「同じオリジン」プロキシ（docs/iphone-rime.md）。
//
// rime-server は WebApp の静的ファイルを配らない。iPhone の試験では WebApp・API・内蔵 Relay を
// 1 つの https オリジンから出したいので、この小さなプロキシが 1 つのポートで次を受け持つ。
//   /v1/*  /healthz  → rime-server（HTTP）
//   /relay           → rime-server（HTTP と WebSocket）
//   それ以外          → apps/web/build の静的ファイル（存在しない拡張子なしのパスは index.html）
// トンネル（Tailscale Funnel / cloudflared）はこのポートを向ける。待ち受けは 127.0.0.1 だけ。
// 依存は Node の標準ライブラリだけ。
//
// 使い方: node packages/crypto-interop/tools/rime-origin.ts [--listen 127.0.0.1:8090] [--upstream 127.0.0.1:8080] [--root apps/web/build]

import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { connect, type Socket } from "node:net";
import { extname, resolve, sep } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    listen: { type: "string", default: "127.0.0.1:8090" },
    upstream: { type: "string", default: "127.0.0.1:8080" },
    root: { type: "string", default: "apps/web/build" },
  },
});

interface Address {
  host: string;
  port: number;
}

function hostPort(text: string, label: string): Address {
  const index = text.lastIndexOf(":");
  const port = Number(text.slice(index + 1));
  if (index <= 0 || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`${label} must look like 127.0.0.1:8090`);
  }
  return { host: text.slice(0, index), port };
}

/** 待ち受けも転送先も loopback だけ。指定ミスで LAN やインターネットに直接公開しない。 */
function loopback(address: Address, label: string): Address {
  if (address.host !== "localhost" && !/^127(?:\.\d{1,3}){3}$/u.test(address.host)) {
    throw new Error(`${label} must be a loopback address (127.x.x.x or localhost)`);
  }
  return address;
}

const listen = loopback(hostPort(values.listen, "--listen"), "--listen");
const upstream = loopback(hostPort(values.upstream, "--upstream"), "--upstream");
const root = resolve(values.root);

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};

function proxied(path: string): boolean {
  return path === "/healthz" || path === "/relay" || path.startsWith("/v1/");
}

function forwardedHeaders(request: IncomingMessage): Record<string, string | string[] | undefined> {
  // Host は変えない（rime-server が署名する origin と一致させるため）。
  return {
    ...request.headers,
    "x-forwarded-proto": "https",
    "x-forwarded-host": request.headers.host ?? "",
  };
}

function relayHttp(request: IncomingMessage, response: ServerResponse): void {
  const outbound = httpRequest(
    {
      ...upstream,
      method: request.method,
      path: request.url,
      headers: forwardedHeaders(request),
    },
    (inbound) => {
      response.writeHead(inbound.statusCode ?? 502, inbound.headers);
      inbound.pipe(response);
    },
  );
  outbound.on("error", () => {
    if (!response.headersSent) response.writeHead(502, { "content-type": "text/plain" });
    response.end("rime-server is not reachable\n");
  });
  request.pipe(outbound);
}

async function serveStatic(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
): Promise<void> {
  let target = resolve(root, `.${decodeURIComponent(path)}`);
  if (target !== root && !target.startsWith(root + sep)) {
    response.writeHead(403).end();
    return;
  }
  let info = await stat(target).catch(() => null);
  if (info !== null && info.isDirectory()) {
    target = resolve(target, "index.html");
    info = await stat(target).catch(() => null);
  }
  if (info === null && extname(path) === "") {
    // SPA のフォールバック（/confirm など）。
    target = resolve(root, "index.html");
    info = await stat(target).catch(() => null);
  }
  if (info === null || !info.isFile()) {
    response.writeHead(404, { "content-type": "text/plain" }).end("not found\n");
    return;
  }
  response.writeHead(200, {
    "content-type": TYPES[extname(target)] ?? "application/octet-stream",
    "content-length": info.size,
    // Service Worker とページは毎回確かめさせる（更新が古いまま残るのを避ける）。
    "cache-control": target.includes(`${sep}_app${sep}immutable${sep}`)
      ? "public, max-age=31536000, immutable"
      : "no-cache",
    "x-content-type-options": "nosniff",
    "content-security-policy": "frame-ancestors 'none'",
  });
  if (request.method === "HEAD") response.end();
  else createReadStream(target).pipe(response);
}

/** origin-form（`/` で始まり `//` や `\\` を含まない）だけを受ける。それ以外は null。 */
function targetPath(target: string | undefined): string | null {
  if (target === undefined || !target.startsWith("/") || target.startsWith("//")) return null;
  if (target.includes("\\")) return null;
  try {
    return new URL(target, "http://placeholder").pathname;
  } catch {
    return null;
  }
}

const server = createServer((request, response) => {
  const path = targetPath(request.url);
  if (path === null) {
    response.writeHead(400, { "content-type": "text/plain" }).end("bad request target\n");
    return;
  }
  if (proxied(path)) {
    relayHttp(request, response);
    return;
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    response.writeHead(405).end();
    return;
  }
  serveStatic(request, response, path).catch(() => {
    if (!response.headersSent) response.writeHead(400);
    response.end();
  });
});

// WebSocket（/relay）。ヘッダーごと rime-server へ渡し、あとはバイト列をそのまま流す。
server.on("upgrade", (request: IncomingMessage, socket: Socket, head: Buffer) => {
  if (targetPath(request.url) !== "/relay") {
    socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
    return;
  }
  const outbound = connect(upstream.port, upstream.host, () => {
    const headers = Object.entries(forwardedHeaders(request))
      .map(([name, value]) => `${name}: ${Array.isArray(value) ? value.join(", ") : value}\r\n`)
      .join("");
    outbound.write(`${request.method} ${request.url} HTTP/1.1\r\n${headers}\r\n`);
    outbound.write(head);
    socket.pipe(outbound).pipe(socket);
  });
  const close = () => {
    socket.destroy();
    outbound.destroy();
  };
  outbound.on("error", close);
  socket.on("error", close);
});

server.listen(listen.port, listen.host, () => {
  process.stdout.write(
    `rime-origin: http://${listen.host}:${listen.port}  (static ${root}, upstream ${upstream.host}:${upstream.port})\n`,
  );
});

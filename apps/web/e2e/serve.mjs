/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/strict-boolean-expressions -- apps/web に Node の型がない試験用のスクリプト */
// Playwright の試験だけで使う静的な配信（SPA: 無いパスは index.html）。製品には入らない。
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";

// 三つ目の引数 `cache` で、BFCache に入れる配信（`no-store` を付けない）にする（bfcache-build の試験だけ）。
const [root = "", port = "4310", mode = ""] = process.argv.slice(2);
const base = resolve(root);
/** @type {Record<string, string>} */
const types = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".wasm": "application/wasm",
};

/**
 * @param {string} path
 * @returns {Promise<string | null>}
 */
async function file(path) {
  const target = normalize(join(base, path));
  if (!target.startsWith(base)) return null;
  try {
    return (await stat(target)).isFile() ? target : null;
  } catch {
    return null;
  }
}

/**
 * 文書の読み込みは SW を通るので（t569）、Playwright の `route` では待たせられない。試験は、行き先・待つ時間・状態を
 * cookie `rime-test-document` に書いて頼む（`sheet-revoke-landing.spec.ts`）。行き先は、`/` のほかは検索部を問わない。
 *
 * @param {import("node:http").IncomingMessage} request
 * @returns {Promise<number | null>} 製品のファイルの代わりに返す状態
 */
async function held(request) {
  const asked = /(?:^|; )rime-test-document=([^;]+)/u.exec(request.headers.cookie ?? "")?.[1];
  if (asked === undefined || request.headers["sec-fetch-mode"] !== "navigate") return null;
  const [path = "", wait = "", status = ""] = decodeURIComponent(asked).split(" ");
  const url = request.url ?? "/";
  if (url !== path && (path === "/" || !url.startsWith(`${path}?`))) return null;
  await new Promise((done) => {
    setTimeout(done, Number(wait));
  });
  return status === "" ? null : Number(status);
}

createServer((request, response) => {
  const { pathname } = new URL(request.url ?? "/", "http://localhost");
  void (async () => {
    const instead = await held(request);
    if (instead !== null) {
      response.writeHead(instead).end();
      return;
    }
    const path = (await file(decodeURIComponent(pathname))) ?? join(base, "index.html");
    const body = await readFile(path);
    response.writeHead(200, {
      "content-type": types[extname(path)] ?? "application/octet-stream",
      "cache-control": mode === "cache" ? "private, max-age=0" : "no-store",
    });
    response.end(body);
  })().catch(() => {
    response.writeHead(500);
    response.end();
  });
}).listen(Number(port), "127.0.0.1");

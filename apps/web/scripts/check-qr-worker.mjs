/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/strict-boolean-expressions -- apps/web に Node の型がないビルド後の検査スクリプト */
// 本番ビルドの QR worker の出力を検査する（設計 4.5.1）。`pnpm build` の最後に走る。
// 同一 origin の静的ファイルであること、インライン・Blob・CDN を使わないこと、CSP が worker を自オリジンに限ること。
import { readdirSync, readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join, resolve } from "node:path";

const out = resolve(
  new URL("..", import.meta.url).pathname,
  process.env.RIME_WEB_BUILD_DIR ?? "build",
);
const immutable = join(out, "_app/immutable");
/** @param {string} message @returns {never} */
function fail(message) {
  // oxlint-disable-next-line eslint/no-console -- ビルドの検査の失敗は標準エラーに出す
  console.error(`check-qr-worker: ${message}`);
  process.exit(1);
}

const workers = readdirSync(join(immutable, "workers")).filter((name) =>
  /^qr\.worker-.+\.js$/u.test(name),
);
if (workers.length !== 1) fail(`expected exactly one qr.worker-*.js, found ${workers.length}`);
const [workerName = ""] = workers;
const worker = readFileSync(join(immutable, "workers", workerName), "utf8");

const forbidden = [
  /https?:\/\//u,
  /\bblob:https?/u,
  /\bdata:[\w-]+\/[\w+.-]+[;,]/u,
  /createObjectURL/u,
  /importScripts/u,
  /\bimport\s*\(/u,
  /\bfetch\s*\(/u,
];
for (const pattern of forbidden) {
  if (pattern.test(worker)) fail(`worker contains ${pattern}`);
}
if (!worker.includes("jsQR") && !/inversionAttempts|BitMatrix/u.test(worker)) {
  fail("worker does not appear to bundle jsQR");
}

// 参照するクライアントの chunk を探す。
const referrers = [];
const walk = (dir) => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path);
    else if (entry.name.endsWith(".js") && readFileSync(path, "utf8").includes(workerName))
      referrers.push(path);
  }
};
walk(immutable);
const owners = referrers.filter((path) => !path.includes("/workers/"));
if (owners.length !== 1)
  fail(`expected one chunk to reference ${workerName}, found ${owners.length}`);
const chunk = readFileSync(owners[0], "utf8");
const call =
  /new Worker\(new URL\(new URL\(`([^`]+)`,import\.meta\.url\)\.href,``\+import\.meta\.url\),\{type:`module`\}\)/u.exec(
    chunk,
  );
if (call === null) fail("the Worker constructor is not the same-origin module worker form");
if (!/^\.\.\/workers\/qr\.worker-[\w-]+\.js$/u.test(call[1]))
  fail(`unexpected worker URL ${call[1]}`);
if (/createObjectURL/u.test(chunk)) fail("the client chunk builds a Blob URL");

// 本番 CSP: worker-src は 'self' だけ。blob:・data:・外部を足さない。
const html = readFileSync(join(out, "index.html"), "utf8");
const csp = /http-equiv="content-security-policy"\s+content="([^"]*)"/iu.exec(html)?.[1];
if (csp === undefined) fail("index.html has no CSP meta");
const directive = (name) => new RegExp(`(?:^|;)\\s*${name}\\s+([^;]*)`, "u").exec(csp)?.[1].trim();
if (directive("worker-src") !== "'self'") fail(`worker-src is ${directive("worker-src")}`);
if (/blob:|data:|https?:/u.test(directive("script-src") ?? ""))
  fail("script-src allows blob:, data: or a remote origin");
if (/blob:|https?:/u.test(directive("default-src") ?? ""))
  fail("default-src allows blob: or a remote origin");

const gz = (text) => gzipSync(text, { level: 9 }).length;
// oxlint-disable-next-line eslint/no-console -- 検査の結果と転送量を記録する
console.log(
  `check-qr-worker: ok ${workerName} raw=${Buffer.byteLength(worker)}B gzip=${gz(worker)}B (referenced from ${owners[0].slice(out.length + 1)}); CSP worker-src ${directive("worker-src")}`,
);

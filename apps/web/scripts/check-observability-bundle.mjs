/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-assignment, typescript/strict-boolean-expressions -- apps/web に Node の型がないビルド後の検査スクリプト */
// 観測（Sentry）のビルドの検査。`pnpm build` の最後に走る（設計: 既定のビルドには SDK を入れない）。
//
// - 既定（PUBLIC_RIME_OBS_BUILD が 1 でない）: どの出力にも SDK・観測のコード・設定ファイル名がなく、
//   CSP の connect-src は 'self' だけ。
// - 有効（PUBLIC_RIME_OBS_BUILD=1）: SW とページの両方に SDK があり、connect-src に足されたのは DSN の
//   origin だけで、DSN は HTML・CSP に出ない。
// どちらも出力の大きさ（raw と gzip）を表示する。
import { readdirSync, readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { dsnOrigin } from "../src/lib/observability/build-config.ts";

const out = new URL("../build/", import.meta.url).pathname;
/** @param {string} message @returns {never} */
function fail(message) {
  // oxlint-disable-next-line eslint/no-console -- ビルドの検査の失敗は標準エラーに出す
  console.error(`check-observability-bundle: ${message}`);
  process.exit(1);
}

/** @param {string} dir @returns {string[]} */
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

const all = files(out).filter((path) => /\.(?:m?js|html|json|webmanifest)$/u.test(path));
const text = new Map(all.map((path) => [path, readFileSync(path, "utf8")]));
const sw = text.get(join(out, "service-worker.js"));
if (sw === undefined) fail("build/service-worker.js is missing");
const html = text.get(join(out, "index.html")) ?? fail("build/index.html is missing");
const csp = /http-equiv="content-security-policy"\s+content="([^"]*)"/iu.exec(html)?.[1] ?? "";
const connect = /connect-src ([^;]*)/u.exec(csp)?.[1] ?? fail("the CSP has no connect-src");

const enabled = process.env.PUBLIC_RIME_OBS_BUILD === "1";
const dsn = process.env.PUBLIC_RIME_OBS_SENTRY_DSN ?? "";
const sdk = /__SENTRY__|sentry\.javascript\./u;
const probes = [/sentry/iu, /rime-obs\.json/u, /job\.timeline/u, /push\.received/u, /sw\.boot/u];

if (enabled) {
  const origin = dsnOrigin(dsn);
  if (connect.trim() !== `'self' ${origin}`)
    fail(`observability build: connect-src is "${connect}", expected 'self' ${origin}`);
  if (!sdk.test(sw)) fail("observability build: the Service Worker has no SDK");
  const pages = [...text].filter(
    ([path]) => path.includes("_app/immutable") && sdk.test(text.get(path)),
  );
  if (pages.length === 0) fail("observability build: the page bundle has no SDK");
  for (const [path, body] of text) {
    if (path.endsWith(".js")) continue;
    if (body.includes(dsn)) fail(`observability build: the DSN is in ${path}`);
  }
} else {
  for (const [path, body] of text) {
    for (const probe of probes) {
      if (probe.test(body)) fail(`default build: ${path} contains ${probe}`);
    }
  }
  if (connect.trim() !== "'self'")
    fail(`default build: connect-src is "${connect}", expected 'self'`);
}

/** @param {string[]} items @returns {number} */
const bytes = (items) => items.reduce((sum, body) => sum + Buffer.byteLength(body), 0);
const js = [...text].filter(([path]) => path.endsWith(".js")).map(([, body]) => body);
// oxlint-disable-next-line eslint/no-console -- 検査の結果の表示
console.log(
  `check-observability-bundle: ok ${enabled ? "observability" : "default"} build; ` +
    `service-worker.js raw=${Buffer.byteLength(sw)}B gzip=${gzipSync(sw).length}B; ` +
    `all js raw=${bytes(js)}B gzip=${gzipSync(js.join("\n")).length}B; connect-src ${connect}`,
);

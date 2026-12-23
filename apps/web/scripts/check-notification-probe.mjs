/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-return, typescript/strict-boolean-expressions -- apps/web に Node の型がないビルド後の検査スクリプト */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const out = resolve(
  new URL("..", import.meta.url).pathname,
  process.env.RIME_WEB_BUILD_DIR ?? "build",
);
const enabled = process.env.VITE_RIME_NOTIFICATION_PROBE === "1";
const target = "/diagnostics?tap=1";
const declarativeFallback = "probe-declarative-fallback";
const anchorMarkers = ["notification-probe-v6a", "#probe="];
const f2Markers = [
  "f2_10",
  "notification-probe-f2",
  "probe-count-shown",
  "probe-count-closed",
  "probe-count-end",
];
const labels = [
  "試験通知を出す",
  "試験通知から開きました",
  "Rime 試験通知",
  "分後に試験通知を送る",
  "/v1/devices/self/push/probe",
  "probe-shown",
  "probe-show-failed",
  "F2（1 秒）",
  "F2（5 秒）",
  "F2（10 秒）",
];
const files = readdirSync(out, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.(?:m?js|html|json|webmanifest|map)$/u.test(entry.name))
  .map((entry) => join(entry.parentPath, entry.name));
const contents = new Map(files.map((path) => [path, readFileSync(path, "utf8")]));
const worker = contents.get(join(out, "service-worker.js"));
const page = contents.get(join(out, "index.html"));
if (!worker || !page) throw new Error("check-notification-probe: build output is missing");

if (enabled) {
  const browser = [...contents].filter(([path]) => path.endsWith(".js") && path.includes("/_app/"));
  for (const marker of [...labels, ...anchorMarkers, ...f2Markers, target, "probeLanding"]) {
    if (!browser.some(([, body]) => body.includes(marker)))
      throw new Error(`check-notification-probe: probe page is missing ${marker}`);
  }
  for (const marker of [
    target,
    ...anchorMarkers,
    ...f2Markers,
    "notification_probe",
    "probe-received",
    "probe-showing",
    declarativeFallback,
  ]) {
    if (!worker.includes(marker))
      throw new Error(`check-notification-probe: worker is missing ${marker}`);
  }
} else {
  const markers = [
    ...labels,
    target,
    ...anchorMarkers,
    ...f2Markers,
    "probeLanding",
    "v6a",
    "NotificationProbe",
    "notification_probe",
    "probeVariant",
    "probe-reserved",
    "probe-received",
    "probe-showing",
    "probe-declarative-native",
    declarativeFallback,
    "probe-close",
    "probe-landed",
  ];
  for (const [path, body] of contents) {
    // A CSP digest may contain "v6a" by chance. Scan the rest of the HTML and all other output.
    const searchable = path.endsWith(".html")
      ? body.replaceAll(/<meta http-equiv="content-security-policy"[^>]*>/gu, (policy) =>
          policy.replaceAll(/'sha256-[A-Za-z0-9+/]{43}='/gu, ""),
        )
      : body;
    const marker = markers.find((value) => searchable.includes(value));
    if (marker !== undefined)
      throw new Error(`check-notification-probe: default build contains ${marker} in ${path}`);
  }
}
// oxlint-disable-next-line eslint/no-console -- ビルドの検査結果
console.log(`check-notification-probe: ok (${enabled ? "probe" : "default"} build)`);

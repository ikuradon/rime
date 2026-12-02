/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-return, typescript/strict-boolean-expressions -- apps/web に Node の型がないビルド後の検査スクリプト */
// シートの部品の試しのページ（`VITE_RIME_UI_HARNESS=1`）と、文書の離脱の確かめ（`VITE_RIME_LEAVE_CONFIRM=1`）が、
// 製品のビルドに入らないことを確かめる（docs/ui-sheets.md 4.4・6.1。check-notification-probe.mjs と同じ形）。
// 試験用のビルドでは、印のあるものだけが入っていることを確かめる。
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const out = resolve(
  new URL("..", import.meta.url).pathname,
  process.env.RIME_WEB_BUILD_DIR ?? "build",
);
const harness = process.env.VITE_RIME_UI_HARNESS === "1";
const leave = process.env.VITE_RIME_LEAVE_CONFIRM === "1";
// 試しのページの中身（Harness.svelte・HarnessOther.svelte・Counted.svelte）と作り物の処理にだけある文字列。
const harnessMarkers = [
  "シートの試し",
  "ガードのシート",
  "承認待ちを置く（試し）",
  "1 秒後に段階を進める",
  "ページの寿命の中止",
  "試しの操作を中止しますか？",
  "ホームのガードのシート",
  "本物の見張りを始める（試し）",
  "rimeUiHarness",
  // 接続アプリのページの作り物の処理（harness-clients.ts。docs/ui-s6-plan.md 4.3・5.2 の UI-S6a）。
  "rime-ui-harness:clients",
  // 端末の照合の段階の作り物（harness-devices.ts。docs/ui-s5-plan.md 4.1・11.2 の UI-S5a）。
  "rime-ui-harness:sas",
  // 試しのページの外のシートの積み直しを止める仕掛け（RestackGate.svelte。UI-S5b 直し 1 の P3）。
  "pauseSheetRestack",
];
// SW の push の中の承認の知らせを落とす注入（service-worker/main.ts。R1d-2 本体）。試験用のビルドでも、
// `VITE_RIME_PUSH_DELIVERY_DROP=1` のときだけ入る。
// `pushSignal`: the worker's test-only hook (its option and its call) must be compiled out too, not only the
// marked drop (t365-2 2).
const pushDropMarkers = ["rime-test:push-delivery-drop", "pushSignal"];
const pushDrop = harness && process.env.VITE_RIME_PUSH_DELIVERY_DROP === "1";
// leave-guard.ts の、試験用のビルドだけで残る印。
const leaveMarkers = ["rimeLeaveConfirm", "armed"];
const files = readdirSync(out, { recursive: true, withFileTypes: true })
  .filter(
    (entry) => entry.isFile() && /\.(?:m?js|html|json|webmanifest|map|css)$/u.test(entry.name),
  )
  .map((entry) => join(entry.parentPath, entry.name));
const contents = new Map(files.map((path) => [path, readFileSync(path, "utf8")]));
if (!contents.has(join(out, "index.html")))
  throw new Error("check-ui-harness: build output is missing");

function expectPresent(markers, label) {
  for (const marker of markers) {
    if (![...contents.values()].some((body) => body.includes(marker)))
      throw new Error(`check-ui-harness: ${label} build is missing ${marker}`);
  }
}

function expectAbsent(markers, label) {
  for (const [path, body] of contents) {
    const marker = markers.find((value) => body.includes(value));
    if (marker !== undefined)
      throw new Error(`check-ui-harness: ${label} build contains ${marker} in ${path}`);
  }
}

if (harness) expectPresent(harnessMarkers, "harness");
else expectAbsent(harnessMarkers, "default");
if (pushDrop) expectPresent(pushDropMarkers, "push-delivery-drop");
else expectAbsent(pushDropMarkers, harness ? "harness" : "default");
if (leave) expectPresent(leaveMarkers, "leave-confirm");
else expectAbsent(["rimeLeaveConfirm"], "default");
// oxlint-disable-next-line eslint/no-console -- ビルドの検査結果
console.log(
  `check-ui-harness: ok (harness ${harness ? "on" : "off"}, leave-confirm ${leave ? "on" : "off"}, push-delivery-drop ${pushDrop ? "on" : "off"})`,
);

/// <reference lib="webworker" />

// Service Worker の入口。必要な機能（lib/platform/requirements.ts）が足りなければ、ジョブを処理せず
// 一般の通知だけを出す。そろっていれば main.ts の通常の配線を始める。

// 最初に置く: 残りの SW が始まるのを待たずに、つながらない起動に応える（t569）。
// oxlint-disable-next-line import/no-unassigned-import -- 登録だけの読み込み
import "./offline.ts";
import { missingFeatures } from "../lib/platform/requirements.ts";
import { start } from "./main.ts";
import { startUnsupported } from "./unsupported.ts";

declare const self: ServiceWorkerGlobalScope;

if (missingFeatures(self, "worker").length > 0) {
  startUnsupported();
} else {
  start();
}

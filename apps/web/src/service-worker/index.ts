/// <reference lib="webworker" />

// Service Worker の入口。必要な機能（lib/platform/requirements.ts）が足りなければ、ジョブを処理せず
// 一般の通知だけを出す。そろっていれば main.ts の通常の配線を始める。

import { missingFeatures } from "../lib/platform/requirements.ts";
import { start } from "./main.ts";
import { startUnsupported } from "./unsupported.ts";

declare const self: ServiceWorkerGlobalScope;

if (missingFeatures(self, "worker").length > 0) {
  startUnsupported();
} else {
  start();
}

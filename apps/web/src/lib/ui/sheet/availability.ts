/**
 * URL から開くシートを、アカウントの起動の結果で決める（docs/ui-sheets.md 3.3）。起動中は `sheet=` を消さずに
 * 待ち、`ready` で開く。`ready` 以外で終わったら（未登録・失敗など）、開けないと決めて外す。
 */
import type { Phase } from "../app.svelte.ts";
import type { Availability } from "./controller.svelte.ts";

export function afterStartup(phase: Phase): Availability {
  if (phase === "loading") return "pending";
  return phase === "ready" ? "ok" : "missing";
}

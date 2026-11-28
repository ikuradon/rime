import { loadRuntimeConfig } from "./runtime-config.ts";
import type { Context } from "./schema.ts";
import type { Sink } from "./sink.ts";

// vite.config.ts の `define` が埋める定数。無効のビルドでは `false` に置き換わり、これを条件にした枝は
// （SDK の動的 import を含め）バンドルから消える。モジュールをまたぐ定数にすると畳み込まれないので、
// 使う場所ごとに宣言する。
declare const RIME_OBS_BUILD: boolean;
declare const RIME_OBS_DSN: string;

/** SW のスタックのファイル名は、SW のスクリプト 1 つ（依存はそこにまとまる）だけ。 */
const SW_FILES: ReadonlySet<string> = new Set(["service-worker.js"]);

/**
 * ページのスタックのファイル名として送ってよいもの: ブラウザが実際に読み込んだ同一オリジンのスクリプト
 * （Resource Timing）のファイル名。エラーの文面ではなく、ブラウザの記録を出所にする。
 */
function pageFiles(): ReadonlySet<string> {
  const names = new Set<string>();
  for (const entry of performance.getEntriesByType("resource")) {
    try {
      const url = new URL(entry.name);
      if (url.origin === location.origin && url.pathname.endsWith(".js"))
        names.add(url.pathname.slice(url.pathname.lastIndexOf("/") + 1));
    } catch {
      // 読めない記録は使わない。
    }
  }
  return names;
}

/**
 * Sink を用意する。無効のビルドでは何もせず null を返す（この関数の中の動的 import ごと、バンドルから消える）。
 * 有効のビルドでも、実行時の設定（`/rime-obs.json`）が有効でなければ null。SDK はそのときだけ読み込む。
 */
export function loadSink(context: Context): Promise<Sink | null> {
  if (!RIME_OBS_BUILD) return Promise.resolve(null);
  return (async () => {
    const config = await loadRuntimeConfig();
    if (config === null) return null;
    const { createSentrySink } = await import("./sentry-sink.ts");
    return createSentrySink({
      dsn: RIME_OBS_DSN,
      environment: config.environment,
      files: context === "sw" ? () => SW_FILES : pageFiles,
    });
  })().catch(() => null);
}

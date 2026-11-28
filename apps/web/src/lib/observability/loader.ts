import { loadFileManifest } from "./file-manifest.ts";
import { loadRuntimeConfig } from "./runtime-config.ts";
import type { Context } from "./schema.ts";
import type { KnownFiles } from "./scrub.ts";
import type { Sink } from "./sink.ts";

// vite.config.ts の `define` が埋める定数。無効のビルドでは `false` に置き換わり、これを条件にした枝は
// （SDK の動的 import を含め）バンドルから消える。モジュールをまたぐ定数にすると畳み込まれないので、
// 使う場所ごとに宣言する。
declare const RIME_OBS_BUILD: boolean;
declare const RIME_OBS_DSN: string;

/** SW のスタックのファイル名は、SW のスクリプト 1 つ（依存はそこにまとまる）だけ。 */
const SW_FILES: KnownFiles = { known: () => new Set(["service-worker.js"]) };

/**
 * Sink を用意する。無効のビルドでは何もせず null を返す（この関数の中の動的 import ごと、バンドルから消える）。
 * 有効のビルドでも、実行時の設定（`/rime-obs.json`）が有効でなければ null。SDK はそのときだけ読み込む。
 */
export function loadSink(context: Context): Promise<Sink | null> {
  if (!RIME_OBS_BUILD) return Promise.resolve(null);
  return (async () => {
    const config = await loadRuntimeConfig();
    if (config === null) return null;
    // ページ: ビルドが生成した成果物の一覧にあるファイル名だけ。それ以外は固定の `page`。
    const names = context === "sw" ? undefined : await loadFileManifest();
    const { createSentrySink } = await import("./sentry-sink.ts");
    return createSentrySink({
      dsn: RIME_OBS_DSN,
      environment: config.environment,
      files: names === undefined ? SW_FILES : { known: () => names, other: "page" },
    });
  })().catch(() => null);
}

/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-assignment, typescript/strict-boolean-expressions -- apps/web に Node の型がないビルド後のスクリプト */
// 観測のビルド（PUBLIC_RIME_OBS_BUILD=1）のときだけ、ビルドの出力 `build/_app/**/*.js` のファイル名の一覧
// `build/rime-obs-files.json` を作る。ページのスタックに残してよいファイル名は、この一覧にあるものだけ
// （実行時に集めた URL からは作らない）。既定のビルドでは何も作らず、残っていれば消す。
import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const out = resolve(
  new URL("..", import.meta.url).pathname,
  process.env.RIME_WEB_BUILD_DIR ?? "build",
);
const target = join(out, "rime-obs-files.json");

/** @param {string} dir @returns {string[]} */
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

if (process.env.PUBLIC_RIME_OBS_BUILD === "1") {
  const names = [
    ...new Set(
      files(join(out, "_app"))
        .filter((path) => path.endsWith(".js"))
        .map((path) => path.slice(path.lastIndexOf("/") + 1)),
    ),
  ].toSorted();
  writeFileSync(target, `${JSON.stringify({ v: 1, files: names })}\n`);
  // oxlint-disable-next-line eslint/no-console -- 生成の結果の表示
  console.log(`generate-observability-files: ${names.length} files -> rime-obs-files.json`);
} else {
  rmSync(target, { force: true });
}

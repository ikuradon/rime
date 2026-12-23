/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-return, typescript/strict-boolean-expressions -- apps/web に Node の型がないビルド後の検査スクリプト */
// L50 の旧い試験用の入力が Web・SW・キットの成果物に残らないことを確かめる。
// 使い方: node scripts/check-client-metadata-gate.mjs [ビルドのディレクトリ ...]（今いる場所から見たパス。
// 既定は apps/web の RIME_WEB_BUILD_DIR か build）
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = new URL("..", import.meta.url).pathname;
const dirs = process.argv.slice(2);
const targets =
  dirs.length > 0
    ? dirs.map((dir) => resolve(dir))
    : [resolve(root, process.env.RIME_WEB_BUILD_DIR ?? "build")];
const markers = [
  "VITE_RIME_SHARED_CLIENT_METADATA",
  "SHARED_CLIENT_METADATA",
  "clientMetadataWriterEnabled",
  "client-metadata-gate",
];
let checked = 0;
for (const out of targets) {
  const files = readdirSync(out, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(?:m?js|html|json|webmanifest|map)$/u.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name));
  if (!files.some((path) => path.endsWith("index.html")))
    throw new Error(`check-client-metadata-gate: build output is missing in ${out}`);
  for (const path of files) {
    const body = readFileSync(path, "utf8");
    const marker = markers.find((value) => body.includes(value));
    if (marker !== undefined)
      throw new Error(`check-client-metadata-gate: ${path} contains ${marker}`);
  }
  checked += files.length;
}
// oxlint-disable-next-line eslint/no-console -- ビルドの検査結果
console.log(`check-client-metadata-gate: ok (${targets.length} builds, ${checked} files)`);

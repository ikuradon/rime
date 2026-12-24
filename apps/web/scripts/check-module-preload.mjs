/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-assignment, typescript/no-unsafe-call, typescript/no-unsafe-member-access, typescript/no-unsafe-return, typescript/strict-boolean-expressions -- apps/web に Node の型がないビルド後の検査スクリプト */
// 画面を開くとき、Vite の補助の関数が JS の `<link rel="modulepreload">` を足さないことを検査する（t568、vite.config.ts）。
// WebKit は、そのリンクで届かなかったファイルを、文書を読み込み直しても失敗のまま扱う。CI に WebKit は無く、Chromium の
// 試験はリンクがあっても通るので、ここで守る。関数に渡る一覧には、読み込み直すと戻る CSS だけが残る。
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const out = resolve(
  new URL("..", import.meta.url).pathname,
  process.env.RIME_WEB_BUILD_DIR ?? "build",
);
const lists = readdirSync(join(out, "_app"), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
  .map((entry) => join(entry.parentPath, entry.name))
  .flatMap((path) => {
    const code = readFileSync(path, "utf8");
    if (!code.includes("__vite__mapDeps")) return [];
    const list = /const __vite__mapDeps=[^[\]]*\[([^\]]*)\]/u.exec(code)?.[1];
    if (list === undefined)
      throw new Error(`check-module-preload: cannot read the list in ${path}`);
    return [{ path, files: list.split(",").map((file) => file.trim().slice(1, -1)) }];
  });
// どの画面にも CSS があるので、一覧が一つも無ければ、Vite の出力の形が変わっている。
if (lists.length === 0) throw new Error("check-module-preload: no preload list in the build");
for (const { path, files } of lists) {
  const other = files.filter((file) => !file.endsWith(".css"));
  if (other.length > 0)
    throw new Error(
      `check-module-preload: ${path} preloads ${String(other.length)} files that are not CSS, for example ${other[0]}`,
    );
}
// oxlint-disable-next-line eslint/no-console -- 成功の表示
console.log("check-module-preload: ok (pages preload CSS only)");

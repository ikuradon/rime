/* oxlint-disable typescript/no-unsafe-argument, typescript/no-unsafe-call, typescript/no-unsafe-member-access -- apps/web に Node の型がないビルド後の検査スクリプト */
// 本番ビルドの HTML が Service Worker を自動で登録しないことを検査する。
// 登録は、ページが必要な機能を検査したあと（routes/+layout.svelte）だけに行う。
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const out = resolve(
  new URL("..", import.meta.url).pathname,
  process.env.RIME_WEB_BUILD_DIR ?? "build",
);
const html = readFileSync(join(out, "index.html"), "utf8");
if (/serviceWorker\.register|service-worker\.js/u.test(html)) {
  // oxlint-disable-next-line eslint/no-console -- ビルドの検査の失敗は標準エラーに出す
  console.error(
    "check-no-auto-sw: build/index.html registers the Service Worker before the feature check",
  );
  process.exit(1);
}
// oxlint-disable-next-line eslint/no-console -- 成功の表示
console.log("check-no-auto-sw: ok (no automatic Service Worker registration in build/index.html)");

import { readFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";

// 試験では Vite が CSS を空にするので、ファイルを直接読む。
const css = readFileSync(new URL("app.css", import.meta.url), "utf8");

function rule(selector: string): string {
  const start = css.indexOf(`\n${selector} {`);
  expect(start).toBeGreaterThanOrEqual(0);
  return css.slice(start, css.indexOf("}", start));
}

// iPhone の切り分け（2026-11-29）: 未選択の「基本」の丸が黒く塗られて見えた。
test("the template radio is drawn by Rime: empty ring unselected, dot selected, focus ring", () => {
  // iOS の Safari が暗い color-scheme で未選択の丸を塗らないよう、既定の描画を使わない。
  expect(rule('.choice input[type="radio"]')).toContain("appearance: none");
  expect(rule('.choice input[type="radio"]')).toContain("background: transparent");
  expect(rule('.choice input[type="radio"]::before')).toContain("transform: scale(0)");
  expect(rule('.choice input[type="radio"]:checked::before')).toContain("transform: scale(1)");
  expect(rule('.choice input[type="radio"]:focus-visible')).toContain("outline: 3px solid");
});

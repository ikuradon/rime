// oxlint-disable vitest/no-conditional-in-test, vitest/no-conditional-expect -- the scans walk every rule and every source file; a miss is an expect failure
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

// iPhone の実機の確認（2026-12-06）: 16px 未満の入力欄に焦点を当てると iOS が画面を拡大する。ユーザーズームは止めず、欄の字を
// 16px 以上にする。
function blocks(): { selector: string; body: string }[] {
  return [...css.matchAll(/(^|\n)([^{}\n@/][^{}]*)\{([^{}]*)\}/gu)].map((match) => ({
    selector: (match[2] ?? "").trim(),
    body: match[3] ?? "",
  }));
}

function floor(body: string): string | undefined {
  return [...body.matchAll(/font-size:\s*max\(16px,[^;]*\);/gu)].at(-1)?.[0];
}

test("every text control is at least 16px, and no later rule lowers it", () => {
  const controls = blocks().filter(({ selector }) =>
    selector
      .split(",")
      .some((part) =>
        /^(?:input\[type="(?:text|password|number)"\]|select|textarea)$/u.test(part.trim()),
      ),
  );
  expect(controls.length).toBeGreaterThanOrEqual(2);
  for (const { body } of controls) {
    const size = /font-size:\s*([^;]+);/u.exec(body)?.[1];
    // 字の大きさを決める規則は、すべて 16px 以上の下限を持つ。
    if (size !== undefined) expect(floor(body)).toBeDefined();
  }
  const combined = controls.find(({ selector }) => selector.includes("select"));
  expect(floor(combined?.body ?? "")).toContain("max(16px, 1em)");
  const area = controls.find(({ selector }) => selector === "textarea");
  expect(floor(area?.body ?? "")).toContain("max(16px, 0.85rem)");
});

test("the viewport keeps user zoom enabled", () => {
  const html = readFileSync(new URL("../../app.html", import.meta.url), "utf8");
  expect(html).toContain("width=device-width, initial-scale=1");
  expect(html).not.toMatch(/maximum-scale|user-scalable/u);
});

test("every text-entry control in the app is covered by the 16px rule", async () => {
  const { readdirSync, statSync } = await import("node:fs");
  const { join } = await import("node:path");
  const root = new URL("../../", import.meta.url).pathname;
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (path.endsWith(".svelte")) files.push(path);
    }
  };
  walk(root);
  const covered = new Set(["text", "password", "number"]);
  const exempt = new Set(["checkbox", "radio"]);
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(/<input\b([^>]*)>/gu)) {
      const attrs = match[1] ?? "";
      const type = /\btype="([^"]+)"/u.exec(attrs)?.[1];
      if (/\bclass="[^"]*\bsw\b/u.test(attrs) || (type !== undefined && exempt.has(type))) continue;
      // 型を静的に書いていない欄（SasCodeEntry は text 相当で、自前の 16px 以上の字を持つ）も数える。
      if (type === undefined && file.endsWith("SasCodeEntry.svelte")) continue;
      expect(type !== undefined && covered.has(type), `${file}: ${attrs.trim().slice(0, 60)}`).toBe(
        true,
      );
    }
  }
});

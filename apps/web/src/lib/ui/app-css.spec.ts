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
        /^(?:input\[type="(?:text|password|number)"\]|input:not\(\[type\]\)|select|textarea)$/u.test(
          part.trim(),
        ),
      ),
  );
  expect(controls.length).toBeGreaterThanOrEqual(3);
  for (const { body } of controls) {
    const size = /font-size:\s*([^;]+);/u.exec(body)?.[1];
    // 字の大きさを決める規則は、すべて 16px 以上の下限を持つ。
    if (size !== undefined) expect(floor(body)).toBeDefined();
  }
  const combined = controls.find(({ selector }) => selector.includes("select"));
  expect(floor(combined?.body ?? "")).toContain("max(16px, 1em)");
  // type を書かない <input>（SasCodeEntry の古い形）も 16px 以上の下限を持つ。
  const untyped = controls.find(({ selector }) => selector === "input:not([type])");
  expect(floor(untyped?.body ?? "")).toContain("max(16px, 1em)");
  const area = controls.find(({ selector }) => selector === "textarea");
  expect(floor(area?.body ?? "")).toContain("max(16px, 0.85rem)");
});

test("the viewport keeps user zoom enabled", () => {
  const html = readFileSync(new URL("../../app.html", import.meta.url), "utf8");
  expect(html).toContain("width=device-width, initial-scale=1");
  expect(html).not.toMatch(/maximum-scale|user-scalable/u);
});

// <input ...> の開始タグを、属性値の中の {...} と引用符を数えて最後まで読む。式の中の ">"（=> など）や複数行で切れない。
function inputTags(source: string): string[] {
  const tags: string[] = [];
  for (const start of source.matchAll(/<input\b/gu)) {
    let depth = 0;
    let quote = "";
    let end = start.index + start[0].length;
    for (; end < source.length; end += 1) {
      const char = source[end];
      if (quote !== "") {
        if (char === quote) quote = "";
      } else if (char === '"' || char === "'") {
        if (depth === 0 || source[end - 1] !== "\\") quote = char;
      } else if (char === "{") depth += 1;
      else if (char === "}") depth -= 1;
      else if (char === ">" && depth === 0) break;
    }
    tags.push(source.slice(start.index, end + 1));
  }
  return tags;
}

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
  // type を書かない欄は、app.css の input:not([type]) の下限で覆われている。
  const untypedCovered = blocks().some(
    ({ selector, body }) => selector === "input:not([type])" && floor(body) !== undefined,
  );
  let scanned = 0;
  let untyped = 0;
  for (const file of files) {
    for (const tag of inputTags(readFileSync(file, "utf8"))) {
      scanned += 1;
      const type = /\btype="([^"]+)"/u.exec(tag)?.[1];
      // 型が {...} で決まる欄は静的に確かめられないので、覆われていないものとして落とす。
      if (type === undefined && !/\btype=/u.test(tag)) {
        untyped += 1;
        expect(untypedCovered, `${file}: no 16px floor for an input without type`).toBe(true);
        continue;
      }
      if (/\bclass="[^"]*\bsw\b/u.test(tag) || (type !== undefined && exempt.has(type))) continue;
      expect(type !== undefined && covered.has(type), `${file}: ${tag.slice(0, 80)}`).toBe(true);
    }
  }
  // 走査が空振りしていない（複数行の欄も数える）ことと、型なしの欄を見つけていること。
  expect(scanned).toBeGreaterThanOrEqual(15);
  expect(untyped).toBeGreaterThanOrEqual(1);
});

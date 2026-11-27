import { expect, test } from "vite-plus/test";
import qrGenerator from "qrcode-generator";
import { decodeFrame } from "../camera/qr.worker.ts";
import { QR_DARK, QR_LEVEL, QR_LIGHT, QR_MARGIN, QR_MAX_LENGTH, renderQr } from "./render.ts";

// pairingInvite が受け付ける最大長（1024）の招待。実際の形（rime-pair: + base64url）に合わせる。
const PREFIX = "rime-pair:";
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
function invite(length: number): string {
  let state = 12345;
  let out = PREFIX;
  while (out.length < length) {
    state = (state * 1103515245 + 12345) % 2147483648;
    out += alphabet[state % alphabet.length];
  }
  return out;
}
const REAL = invite(300);
const MAX = invite(QR_MAX_LENGTH);

interface Grid {
  size: number;
  /** true = 暗。余白を含む。 */
  cells: boolean[][];
}

/** 描いた SVG の背景と画素を読み戻す。 */
function grid(svg: SVGSVGElement): Grid {
  const size = Number((svg.getAttribute("viewBox") ?? "").split(" ")[2]);
  const d = svg.querySelector("path")?.getAttribute("d") ?? "";
  const cells = Array.from({ length: size }, () => Array.from({ length: size }, () => false));
  for (const [, x, y] of d.matchAll(/M(\d+) (\d+)h1v1h-1z/gu)) {
    const row = cells[Number(y)];
    if (row !== undefined) row[Number(x)] = true;
  }
  return { size, cells };
}

function flip(g: Grid, x: number, y: number): void {
  const row = g.cells[y] ?? [];
  row[x] = row[x] !== true;
}

/** 表からパスの d を作り直した SVG の複製（損傷の再現用）。 */
function withCells(svg: SVGSVGElement, { cells }: Grid): SVGSVGElement {
  const copy = copyOf(svg);
  let d = "";
  for (const [y, row] of cells.entries()) {
    for (const [x, dark] of row.entries()) d += dark ? `M${x} ${y}h1v1h-1z` : "";
  }
  copy.querySelector("path")?.setAttribute("d", d);
  return copy;
}

function copyOf(svg: SVGSVGElement): SVGSVGElement {
  const copy = svg.cloneNode(true);
  if (!(copy instanceof SVGSVGElement)) throw new TypeError("clone is not an svg");
  return copy;
}

/** 白黒を入れ替えた SVG の複製。 */
function inverted(svg: SVGSVGElement): SVGSVGElement {
  const copy = copyOf(svg);
  copy.querySelector("rect")?.setAttribute("fill", QR_DARK);
  copy.querySelector("path")?.setAttribute("fill", QR_LIGHT);
  return copy;
}

function gray(fill: string | null): number | null {
  if (fill === "#000") return 0;
  if (fill === "#fff") return 255;
  // none・transparent・未指定は描かない（下の画素が見える）。
  return null;
}

/**
 * DOM が実際に作った SVG の画素を作る。viewBox の寸法、背景の rect の位置・実寸・塗り、path の塗りを読み、
 * 塗りが無い・寸法が 0 の要素は何も描かない。page は QR の外側（ページの背景）の灰色（20 = ダーク、255 = ライト）。
 */
function rasterize(
  svg: SVGSVGElement,
  { scale, surround, page }: { scale: number; surround: number; page: number },
): { width: number; height: number; buffer: ArrayBuffer } {
  const [, , w = 0] = (svg.getAttribute("viewBox") ?? "").split(" ").map(Number);
  const size = w;
  const width = (size + surround * 2) * scale;
  const level = Array.from({ length: width * width }, () => page);
  const paint = (x0: number, y0: number, x1: number, y1: number, value: number | null): void => {
    if (value === null) return;
    for (let y = Math.max(0, y0); y < Math.min(width, y1); y += 1) {
      for (let x = Math.max(0, x0); x < Math.min(width, x1); x += 1) level[y * width + x] = value;
    }
  };
  const cell = (n: number): number => (n + surround) * scale;
  const rect = svg.querySelector("rect");
  const num = (name: string): number => Number(rect?.getAttribute(name) ?? 0);
  paint(
    cell(num("x")),
    cell(num("y")),
    cell(num("x") + num("width")),
    cell(num("y") + num("height")),
    gray(rect?.getAttribute("fill") ?? null),
  );
  const path = svg.querySelector("path");
  const dark = gray(path?.getAttribute("fill") ?? null);
  for (const [, x, y] of (path?.getAttribute("d") ?? "").matchAll(/M(\d+) (\d+)h1v1h-1z/gu)) {
    paint(cell(Number(x)), cell(Number(y)), cell(Number(x) + 1), cell(Number(y) + 1), dark);
  }
  const data = new Uint8ClampedArray(width * width * 4);
  for (const [i, value] of level.entries()) data.set([value, value, value, 255], i * 4);
  return { width, height: width, buffer: data.buffer };
}

function readBack(
  svg: SVGSVGElement,
  options: { scale: number; surround: number; page: number },
): string | null {
  const { width, height, buffer } = rasterize(svg, options);
  return decodeFrame({ id: 1, width, height, pixels: buffer }).text;
}

const LIGHT_PAGE = 255;
const DARK_PAGE = 20;
// 純黒のページ。黒のモジュールと同じ色になる最悪のダーク表示。
const BLACK_PAGE = 0;

test("a typical invite round-trips through jsQR on a light page and on a dark page", () => {
  const svg = renderQr(REAL);
  expect(readBack(svg, { scale: 6, surround: 8, page: LIGHT_PAGE })).toBe(REAL);
  expect(readBack(svg, { scale: 6, surround: 8, page: DARK_PAGE })).toBe(REAL);
  expect(readBack(svg, { scale: 3, surround: 8, page: DARK_PAGE })).toBe(REAL);
});

test("an invite of the maximum accepted length (1024) round-trips on a light and on a dark page", () => {
  expect(MAX).toHaveLength(QR_MAX_LENGTH);
  const svg = renderQr(MAX);
  // 画素は DOM の SVG（viewBox・背景 rect・path の塗り）から作る。四辺の白い余白が入っている。
  expect(readBack(svg, { scale: 4, surround: 6, page: LIGHT_PAGE })).toBe(MAX);
  expect(readBack(svg, { scale: 4, surround: 6, page: DARK_PAGE })).toBe(MAX);
  expect(readBack(svg, { scale: 4, surround: 6, page: BLACK_PAGE })).toBe(MAX);
});

function mutated(change: (svg: SVGSVGElement) => void): SVGSVGElement {
  const svg = renderQr(MAX);
  change(svg);
  return svg;
}

test("mutations of the quiet zone are detected: a dark page then breaks the scan", () => {
  const dark = { scale: 4, surround: 6, page: BLACK_PAGE };
  const size = Number(renderQr(MAX).getAttribute("viewBox")?.split(" ")[2]);
  // 対照: 変更なしなら読める。
  expect(readBack(renderQr(MAX), dark)).toBe(MAX);
  const broken = [
    mutated((svg) => svg.querySelector("rect")?.setAttribute("height", "0")),
    mutated((svg) => svg.querySelector("rect")?.setAttribute("width", "0")),
    mutated((svg) => svg.querySelector("rect")?.setAttribute("fill", "transparent")),
    mutated((svg) => svg.querySelector("rect")?.setAttribute("fill", "none")),
    mutated((svg) => svg.querySelector("rect")?.removeAttribute("fill")),
    // 余白なし: 背景が QR の本体（モジュールの範囲）だけ。
    mutated((svg) => {
      const rect = svg.querySelector("rect");
      rect?.setAttribute("x", String(QR_MARGIN));
      rect?.setAttribute("y", String(QR_MARGIN));
      rect?.setAttribute("width", String(size - QR_MARGIN * 2));
      rect?.setAttribute("height", String(size - QR_MARGIN * 2));
    }),
  ];
  for (const [i, svg] of broken.entries())
    expect([i, readBack(svg, dark) === MAX]).toEqual([i, false]);
});

test("the quiet zone is four light modules on every side, inside the SVG", () => {
  const svg = renderQr(REAL);
  const { size, cells } = grid(svg);
  expect(QR_MARGIN).toBe(4);
  for (let i = 0; i < size; i += 1) {
    for (let k = 0; k < QR_MARGIN; k += 1) {
      expect(cells[k]?.[i]).toBe(false);
      expect(cells[size - 1 - k]?.[i]).toBe(false);
      expect(cells[i]?.[k]).toBe(false);
      expect(cells[i]?.[size - 1 - k]).toBe(false);
    }
  }
  const ground = svg.querySelector("rect");
  expect(ground?.getAttribute("fill")).toBe(QR_LIGHT);
  expect(ground?.getAttribute("width")).toBe(String(size));
});

test("the colours are fixed: black on white, with no dependence on the page theme", () => {
  const svg = renderQr(REAL);
  expect(QR_DARK).toBe("#000");
  expect(QR_LIGHT).toBe("#fff");
  expect(svg.querySelector("path")?.getAttribute("fill")).toBe("#000");
  // 色はすべて固定の属性。currentColor・CSS 変数・style に頼らない。
  expect(svg.outerHTML).not.toMatch(/currentColor|var\(|style=/u);
  // 反転した描画は jsQR（dontInvert）では読めない。だから色を変えない。
  expect(readBack(inverted(svg), { scale: 6, surround: 8, page: DARK_PAGE })).toBeNull();
});

test("the error correction level is M and the QR survives damage within that budget", () => {
  expect(QR_LEVEL).toBe("M");
  // 同じ水準・同じ入力で作った表の、規格の符号語の欠け（約 15%）に収まる範囲を壊しても読める。
  const svg = renderQr(REAL);
  const g = grid(svg);
  const damaged: Grid = { size: g.size, cells: g.cells.map((row) => [...row]) };
  // データ領域の中央付近の小さな塊（全体の約 3%）を反転して汚れ・反射を真似る。
  const from = Math.floor(g.size / 2) - 3;
  for (let y = from; y < from + 6; y += 1) {
    for (let x = from; x < from + 6; x += 1) {
      flip(damaged, x, y);
    }
  }
  expect(readBack(withCells(svg, damaged), { scale: 6, surround: 4, page: LIGHT_PAGE })).toBe(REAL);
  // 水準 L で作ったものは同じ入力で M より小さい表（または同じ）になる。選択が測れるようにしておく。
  const low = qrGenerator(0, "L");
  low.addData(REAL, "Byte");
  low.make();
  expect(low.getModuleCount()).toBeLessThanOrEqual(g.size - QR_MARGIN * 2);
});

test("the SVG carries no secret outside its pixels: only fixed attributes", () => {
  const svg = renderQr(REAL);
  const attributes: string[] = [];
  for (const el of [svg, ...svg.querySelectorAll("*")]) {
    for (const name of el.getAttributeNames()) attributes.push(`${name}=${el.getAttribute(name)}`);
  }
  expect(attributes.join("\n")).not.toContain(REAL);
  expect(attributes.join("\n")).not.toContain(REAL.slice(PREFIX.length, PREFIX.length + 16));
  expect(svg.textContent).toBe("");
  expect([...svg.querySelectorAll("*")].map((el) => el.localName)).toEqual(["rect", "path"]);
});

test("empty, over-long and non-ASCII text is refused", () => {
  expect(() => renderQr("")).toThrow(RangeError);
  expect(() => renderQr("a".repeat(QR_MAX_LENGTH + 1))).toThrow(RangeError);
  expect(() => renderQr("rime-pair:あ")).toThrow(RangeError);
});

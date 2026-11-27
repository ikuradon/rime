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

/** 画素に起こす。surround は QR の外側の色（ページの背景）。 */
function pixels(
  { size, cells }: Grid,
  { scale, surround, invert = false }: { scale: number; surround: number; invert?: boolean },
): { width: number; height: number; buffer: ArrayBuffer } {
  const width = (size + surround * 2) * scale;
  const data = new Uint8ClampedArray(width * width * 4);
  for (let y = 0; y < width; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const cx = Math.floor(x / scale) - surround;
      const cy = Math.floor(y / scale) - surround;
      const inside = cx >= 0 && cy >= 0 && cx < size && cy < size;
      // 外側は暗い背景（ダークモードのページ）。QR の内側は白地に黒の画素。
      let value = 20;
      if (inside) value = cells[cy]?.[cx] === true ? 0 : 255;
      if (invert) value = 255 - value;
      const at = (y * width + x) * 4;
      data.set([value, value, value, 255], at);
    }
  }
  return { width, height: width, buffer: data.buffer };
}

function flip(g: Grid, x: number, y: number): void {
  const row = g.cells[y] ?? [];
  row[x] = row[x] !== true;
}

function readBack(
  g: Grid,
  options: { scale: number; surround: number; invert?: boolean },
): string | null {
  const { width, height, buffer } = pixels(g, options);
  return decodeFrame({ id: 1, width, height, pixels: buffer }).text;
}

test("a typical invite round-trips through jsQR, on a light page and on a dark page", () => {
  const g = grid(renderQr(REAL));
  // ライト: QR の外側も明るい。ダーク: 外側が暗い（余白は SVG の内側の白が受け持つ）。
  expect(readBack(g, { scale: 6, surround: 0 })).toBe(REAL);
  expect(readBack(g, { scale: 6, surround: 8 })).toBe(REAL);
  expect(readBack(g, { scale: 3, surround: 8 })).toBe(REAL);
});

test("an invite of the maximum accepted length round-trips", () => {
  expect(MAX).toHaveLength(QR_MAX_LENGTH);
  const g = grid(renderQr(MAX));
  expect(readBack(g, { scale: 4, surround: 6 })).toBe(MAX);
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
  expect(readBack(grid(svg), { scale: 6, surround: 8, invert: true })).toBeNull();
});

test("the error correction level is M and the QR survives damage within that budget", () => {
  expect(QR_LEVEL).toBe("M");
  // 同じ水準・同じ入力で作った表の、規格の符号語の欠け（約 15%）に収まる範囲を壊しても読める。
  const g = grid(renderQr(REAL));
  const damaged: Grid = { size: g.size, cells: g.cells.map((row) => [...row]) };
  // データ領域の中央付近の小さな塊（全体の約 3%）を反転して汚れ・反射を真似る。
  const from = Math.floor(g.size / 2) - 3;
  for (let y = from; y < from + 6; y += 1) {
    for (let x = from; x < from + 6; x += 1) {
      flip(damaged, x, y);
    }
  }
  expect(readBack(damaged, { scale: 6, surround: 4 })).toBe(REAL);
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

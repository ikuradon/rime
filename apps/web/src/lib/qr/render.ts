// 招待（PairingInvite の URI）を QR の SVG に描く（設計 4.5）。
// 文字列は SVG の HTML としては一度も組み立てない: 要素は createElementNS で作り、属性は数値と固定の文字だけを入れる。
// 招待には pairing_secret が入る。描いた画素以外（属性・ログ・URL・保存）には出さない。
import makeQr from "qrcode-generator";

/** 誤り訂正の水準。M（約 15% の欠けまで復元）。画面から読むので、密度を上げすぎず、汚れ・反射にも耐える中間にする。 */
export const QR_LEVEL = "M";
/** 余白（quiet zone）。規格の 4 モジュール。余白も SVG の内側に白で描くので、周りの色（ダークモード）に左右されない。 */
export const QR_MARGIN = 4;
/** 色は常に白地に黒。反転した QR を読めないリーダーがあるので、ダークモードでも変えない。 */
export const QR_DARK = "#000";
export const QR_LIGHT = "#fff";
/** pairingInvite が受け付ける長さの上限と同じ。 */
export const QR_MAX_LENGTH = 1024;

const SVG_NS = "http://www.w3.org/2000/svg";

/** 招待を描く。ASCII 以外、空、長すぎる文字列は投げる。 */
export function renderQr(text: string): SVGSVGElement {
  // oxlint-disable-next-line no-control-regex -- 招待は印字できる ASCII だけ
  if (text === "" || text.length > QR_MAX_LENGTH || !/^[ -~]+$/u.test(text)) {
    throw new RangeError("not a renderable invite");
  }
  const code = makeQr(0, QR_LEVEL);
  code.addData(text, "Byte");
  code.make();
  const count = code.getModuleCount();
  const size = count + QR_MARGIN * 2;
  let path = "";
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (code.isDark(row, col)) path += `M${col + QR_MARGIN} ${row + QR_MARGIN}h1v1h-1z`;
    }
  }

  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "招待コードの QR コード");
  const ground = document.createElementNS(SVG_NS, "rect");
  ground.setAttribute("width", String(size));
  ground.setAttribute("height", String(size));
  ground.setAttribute("fill", QR_LIGHT);
  const modules = document.createElementNS(SVG_NS, "path");
  modules.setAttribute("d", path);
  modules.setAttribute("fill", QR_DARK);
  svg.append(ground, modules);
  return svg;
}

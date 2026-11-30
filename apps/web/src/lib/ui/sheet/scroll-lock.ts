/**
 * 後ろのページのスクロールを止める（docs/ui-sheets.md 2.4）。
 *
 * iOS では `overflow: hidden` だけでは止まらないことがあるので、`body` を `position: fixed` にして今の位置を
 * `top` に写し、外したら元の位置へ戻す。参照の数を数え、確かめの窓が重なっても二重に止めない。
 * 値は CSSOM で書く（CSP の `style-src 'self'` は style 属性の文字列を許さないが、CSSOM は許す）。
 */

let count = 0;
let saved: { x: number; y: number; position: string; top: string; width: string } | undefined;

export function lockScroll(): () => void {
  count += 1;
  if (count === 1) {
    const { style } = document.body;
    saved = {
      x: window.scrollX,
      y: window.scrollY,
      position: style.position,
      top: style.top,
      width: style.width,
    };
    style.position = "fixed";
    style.top = `-${saved.y}px`;
    style.width = "100%";
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    count -= 1;
    if (count > 0 || saved === undefined) return;
    const { x, y, position, top, width } = saved;
    saved = undefined;
    const { style } = document.body;
    style.position = position;
    style.top = top;
    style.width = width;
    if (document.body.getAttribute("style") === "") document.body.removeAttribute("style");
    window.scrollTo(x, y);
  };
}

export function scrollLocked(): boolean {
  return count > 0;
}

// jsdom には `HTMLDialogElement.prototype.showModal`・`close` が無い（docs/ui-sheets.md 6.1）。画面の文の試験
// （vitest + jsdom の `*.svelte.spec.ts`）で、シートと確かめの窓を開いたことにする薄い差し替え。
// top layer・焦点の閉じ込め・Esc の close watcher は真似しない（Playwright の試験で確かめる）。

function showModal(this: HTMLDialogElement): void {
  this.setAttribute("open", "");
}

function close(this: HTMLDialogElement): void {
  if (!this.hasAttribute("open")) return;
  this.removeAttribute("open");
  this.dispatchEvent(new Event("close"));
}

/** 差し替えを入れる。本物がある環境では何もしない。返した関数で外す。 */
export function installDialogShim(): () => void {
  const proto = HTMLDialogElement.prototype;
  if ("showModal" in proto) return () => {};
  Object.defineProperty(proto, "showModal", {
    configurable: true,
    writable: true,
    value: showModal,
  });
  Object.defineProperty(proto, "close", { configurable: true, writable: true, value: close });
  // シートの結果の文を見える所へ動かす（端末の追加）。jsdom には配置が無い。
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    writable: true,
    value: () => {},
  });
  return () => {
    Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    Reflect.deleteProperty(proto, "showModal");
    Reflect.deleteProperty(proto, "close");
  };
}

/** Esc を押したことにする（`cancel` を出し、取り消されなければ閉じる）。 */
export function pressEscape(dialog: HTMLDialogElement): void {
  const cancel = new Event("cancel", { cancelable: true });
  if (dialog.dispatchEvent(cancel)) dialog.close();
}

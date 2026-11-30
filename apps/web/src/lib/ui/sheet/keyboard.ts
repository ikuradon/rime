/**
 * キーボードとシートの高さ（docs/ui-sheets.md 2.4）。
 *
 * シートの中の入力に焦点があり、`visualViewport` の高さが窓の高さより小さいとき、シートの高さの上限を
 * `visualViewport.height` に縮め、下端をキーボードの上（`innerHeight - offsetTop - height`）に合わせる。
 * 値は CSS の変数（`--sheet-vv-height`・`--sheet-vv-bottom`）で渡す。キーボードが閉じたら外す。
 */

const typing = "input:not([type=checkbox]):not([type=radio]):not([type=button]), textarea, select";

export function followKeyboard(dialog: HTMLElement, view: Window = window): () => void {
  // jsdom など、visualViewport の無い環境では何もしない。
  const viewport = (view.visualViewport as VisualViewport | null | undefined) ?? null;
  if (viewport === null) return () => {};
  const clear = (): void => {
    dialog.style.removeProperty("--sheet-vv-height");
    dialog.style.removeProperty("--sheet-vv-bottom");
    delete dialog.dataset["keyboard"];
    if (dialog.getAttribute("style") === "") dialog.removeAttribute("style");
  };
  const update = (): void => {
    const active = dialog.ownerDocument.activeElement;
    const focused =
      active instanceof HTMLElement && dialog.contains(active) && active.matches(typing);
    const { height, offsetTop } = viewport;
    if (!focused || height >= view.innerHeight - 1) {
      clear();
      return;
    }
    dialog.style.setProperty("--sheet-vv-height", `${Math.round(height)}px`);
    const bottom = Math.max(0, view.innerHeight - offsetTop - height);
    dialog.style.setProperty("--sheet-vv-bottom", `${Math.round(bottom)}px`);
    dialog.dataset["keyboard"] = "open";
    active.scrollIntoView({ block: "nearest" });
  };
  // 焦点が外れた直後は、次の焦点が決まってから読む。
  const later = (): void => {
    queueMicrotask(update);
  };
  viewport.addEventListener("resize", update);
  viewport.addEventListener("scroll", update);
  dialog.addEventListener("focusin", update);
  dialog.addEventListener("focusout", later);
  return () => {
    viewport.removeEventListener("resize", update);
    viewport.removeEventListener("scroll", update);
    dialog.removeEventListener("focusin", update);
    dialog.removeEventListener("focusout", later);
    clear();
  };
}

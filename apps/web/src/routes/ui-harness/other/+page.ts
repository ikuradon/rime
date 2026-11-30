import { error } from "@sveltejs/kit";

declare const RIME_UI_HARNESS: boolean;

// シートの部品の試しのページ（docs/ui-sheets.md 6.1）。`VITE_RIME_UI_HARNESS=1` のビルドだけで開く。
export function load(): void {
  if (!RIME_UI_HARNESS) error(404, "Not Found");
}

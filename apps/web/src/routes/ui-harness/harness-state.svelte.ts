/**
 * 試しのページの数え上げ（docs/ui-sheets.md 6.3）。ルートを移っても残るよう、モジュールに置く。
 * 「呼ばれたか」ではなく「別のルート用の中止が実行されたか」「部品が外れたか」を数える。
 */
export const harness = $state({
  /** ページの寿命の中止（別のルートへ実際に移った・ルートの部品が外れた）を実行した回数。 */
  lifetimeAborts: 0,
  /** シートの中身の部品が付いた・外れた回数。 */
  mounts: 0,
  unmounts: 0,
  /** 自動遷移の見直しを頼まれた回数。 */
  rechecks: 0,
});

/**
 * 試験が `globalThis.rimeUiHarness` から呼ぶ仕掛け（試しのページだけ）。照合の返事と、拒否した戻るの積み直しの
 * 一時停止（差し戻し 2: 照合の完了を積み直しの区間に入れる）。
 */
const hooks: Record<string, unknown> = {
  rechecks: () => harness.rechecks,
};

export function harnessHooks(): Record<string, unknown> {
  Reflect.set(globalThis, "rimeUiHarness", hooks);
  return hooks;
}

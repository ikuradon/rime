<script lang="ts">
  // 照合コードの欄（docs/ui-s5-plan.md 6.1。SAS-C の C2 の受け口）。出口は `onSubmit(sid)` だけで、部品が sid を作って
  // 渡す（C2 は 8 桁から sid を作る。8 桁の数字はページにも試行にも渡さない）。入力は部品の中の状態だけで、URL に
  // 入れない。閉じる・「照合画面を閉じる」・BFCache で、ページが部品を作り直して消す（`{#key}`）。S5 の中身は今の
  // 32 桁の欄のまま。
  import { isSid } from "../../storage/index.ts";

  let {
    disabled,
    onSubmit,
  }: {
    /** 今の `busy`・`load?.full`・精算中の抑止。 */
    disabled: boolean;
    onSubmit: (sid: string) => void;
  } = $props();

  let value = $state("");
  const sid = $derived(value.trim().toLowerCase());
</script>

<form
  autocomplete="off"
  aria-label="照合コード"
  onsubmit={(event) => {
    event.preventDefault();
    if (!disabled && isSid(sid)) onSubmit(sid);
  }}
>
  <label for="sas-code">照合コード（カメラなし）</label>
  <input id="sas-code" bind:value spellcheck="false" autocapitalize="off" autocorrect="off" />
  <p class="muted">追加する端末の画面に表示された 32 桁のコードを入力してください。</p>
  <button type="submit" class="secondary" disabled={disabled || !isSid(sid)}>
    絵文字で照合する
  </button>
</form>

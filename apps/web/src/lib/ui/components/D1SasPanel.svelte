<script lang="ts">
  // 追加のシートの中の D1 の照合の欄（docs/ui-s5-plan.md 1 章の 1・7 章）。表示だけ: 試行（`D1SasAttempt`）はページが
  // 持ち、止めるのは制御の確かめの窓（`requestClose("stop")`）を通す。`comparing` の「違う・中止」だけは確かめずに
  // 止める（4.3 の契約 1 の例外）。照合済みは進行中の操作なので、閉じる導線を出さず「中止する」だけを出す
  // （`lock`。docs/ui-sheets.md 4.1）。
  import { SAS_TEXT, type D1SasAttempt } from "../d1-sas-attempt.svelte.ts";
  import type { SheetController } from "../sheet/controller.svelte.ts";
  import SasComparison from "./SasComparison.svelte";

  let {
    attempt,
    controller,
    onReset,
  }: {
    attempt: D1SasAttempt;
    controller: Pick<SheetController, "requestClose">;
    /** 失敗の後の「照合画面を閉じる」（入力の段階に戻す。シートは開いたまま）。 */
    onReset: () => void;
  } = $props();

  let panel = $state<HTMLElement>();
  const view = $derived(attempt.view);

  function stop(): void {
    controller.requestClose("stop");
  }

  // 結果の段階に入ったら、焦点を結果の文へ（7 章）。制御の焦点の戻し（確かめの窓が段階の変化で閉じたとき。描き直しの
  // 後に動く）より後に移すので、次の機会に動かす。
  $effect(() => {
    if (attempt.running) return;
    const target = panel;
    const timer = setTimeout(() => {
      const line = target?.querySelector<HTMLElement>("[data-sas-result], [role='alert']");
      if (line === null || line === undefined) return;
      if (!line.hasAttribute("tabindex")) line.setAttribute("tabindex", "-1");
      line.focus();
    }, 0);
    return () => {
      clearTimeout(timer);
    };
  });
</script>

<div bind:this={panel}>
  {#if attempt.added}
    <!-- 成功: 照合の欄の見出しのすぐ下に文を出し、「照合画面を閉じる」は出さない（7 章）。 -->
    <section class="card" aria-label="絵文字で照合する">
      <h2>絵文字で照合する</h2>
      <p class="success" role="status" tabindex="-1" data-sas-result>端末が追加されました。</p>
      <div class="actions">
        <button
          type="button"
          onclick={() => {
            controller.requestClose("close");
          }}
        >
          閉じる
        </button>
      </div>
    </section>
  {:else}
    {#if view && (attempt.running || view.phase === "aborted")}
      <SasComparison
        role="d1"
        {view}
        remainingSeconds={attempt.remaining}
        onMatch={() => {
          attempt.match();
        }}
        onDifferent={() => {
          attempt.different();
        }}
        onCancel={stop}
        verifiedLabel="中止する"
        stopping={attempt.stopping && !attempt.stopOverdue
          ? SAS_TEXT.stoppingAfterVerified
          : undefined}
        stopOverdue={attempt.stopOverdue ? SAS_TEXT.stopUnconfirmed : undefined}
        onClose={() => {
          controller.requestClose("close");
        }}
      />
    {:else if attempt.running}
      <p role="status">照合の準備中です。</p>
      <button type="button" class="secondary" onclick={stop}>中止する</button>
    {/if}
    {#if attempt.failure}
      <div class="error" role="alert" data-sas-result>
        <span>{attempt.failure}</span>
        {#if attempt.note}<p class="muted">{attempt.note}</p>{/if}
      </div>
    {/if}
    <!-- 入力の段階に戻るのは `run` が返った後だけ（2.7。後片付けの間は理由の文だけ）。 -->
    {#if !attempt.running}
      <button type="button" class="secondary" onclick={onReset}>照合画面を閉じる</button>
    {/if}
  {/if}
</div>

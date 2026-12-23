<script lang="ts">
  // 確認ページの上に残る一行: ほかの依頼（t541）。前面に戻っても、読んでいる途中の依頼は入れ替えない。通知を押した
  // 依頼が別でも、アドレスが届かなければページからは分からないので、画面のどこを見ていても、ここから一度で移れる。
  // 押すと、まだ開いていない依頼の新しいものへ、無ければ次に古いものへ移る（全部を一巡する）。
  // 届いた行はサーバに確かめていないので、件数や「待っている」とは言わない。
  // 行の場所は初めから空けておき、出ても下のボタンを動かさない。
  import { resolve } from "$app/paths";
  import { settleForm } from "../settle-form.ts";
  import { approvals } from "../sheet/auto-navigation.svelte.ts";
  import Icon from "./Icon.svelte";

  let { job }: { job: string } = $props();
  const next = $derived.by(() => {
    const rows = approvals.waiting;
    const others = rows.filter((row) => row.job !== job);
    const older = rows.slice(rows.findIndex((row) => row.job === job) + 1);
    return others.find(({ opened }) => !opened) ?? older[0] ?? others[0];
  });
</script>

{#if approvals.watching}
  <p class="others small" aria-live="polite">
    {#if next !== undefined}
      <a
        href={resolve(`/confirm?${next.url.slice(next.url.indexOf("?") + 1)}`)}
        onclick={() => {
          settleForm(next.job);
        }}
      >
        <Icon name="lock" size="s" />ほかの依頼も届いています
      </a>
    {/if}
  </p>
{/if}

<style>
  .others {
    position: sticky;
    z-index: 4;
    top: env(safe-area-inset-top, 0px);
    min-height: 2.75rem;
    margin: 0 0 0.4rem;
    /* 空の行は、下を流れる本文の操作を遮らない。 */
    pointer-events: none;
  }

  .others a {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    min-height: 2.75rem;
    padding: 0 0.75rem;
    border: 1px solid var(--violet);
    border-radius: var(--radius);
    background: var(--card2);
    pointer-events: auto;
  }
</style>

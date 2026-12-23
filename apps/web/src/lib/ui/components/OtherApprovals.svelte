<script lang="ts">
  // 確認ページの上の一行: ほかにも待っている依頼（t541）。通知のアドレスが届かないと、ページは一番新しい依頼を開く。
  // 押した通知が別の依頼だったときに、ここから一度で移れる。順に押すと全部を一巡する。
  // 行の場所は初めから空けておき、件数が変わっても下のボタンを動かさない。
  import { resolve } from "$app/paths";
  import { settleForm } from "../settle-form.ts";
  import { approvals } from "../sheet/auto-navigation.svelte.ts";
  import Icon from "./Icon.svelte";

  let { job }: { job: string } = $props();
  const others = $derived.by(() => {
    const at = approvals.waiting.findIndex((row) => row.job === job);
    return [...approvals.waiting.slice(at + 1), ...approvals.waiting.slice(0, Math.max(at, 0))];
  });
  const next = $derived(others[0]);
</script>

{#if approvals.watching}
  <p class="others small" aria-live="polite">
    {#if next !== undefined}
      <Icon name="lock" size="s" />
      <a
        href={resolve(`/confirm?${next.url.slice(next.url.indexOf("?") + 1)}`)}
        onclick={() => {
          settleForm(next.job);
        }}
      >
        ほかに承認待ちが {others.length} 件あります
      </a>
    {/if}
  </p>
{/if}

<style>
  .others {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    min-height: 2.75rem;
    margin: 0;
  }

  .others a {
    display: inline-flex;
    align-items: center;
    min-height: 2.75rem;
  }
</style>

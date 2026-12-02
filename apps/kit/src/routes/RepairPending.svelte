<script lang="ts">
  // L129 の「K・ほかの端末: 一覧に件数があり、ログの読取りが 503」と、その状態をこの端末が初めて観測してから 30 分以上
  // の行（docs/i6-log-repair.md「共通: 利用者に見えるもの」）。キットの通常の読取りが 503 で、一覧の件数だけを照合できた。
  // 30 分を過ぎたら中止の導線を出す。中止は、保留中（L129-2）に適格なキットが公開鎖を読んで診断し、回を照会できた場合
  // だけ通る。受付と拒否の文は L129 の行のとおりで、拒否の理由は推測で示さない。
  import { onDestroy, onMount } from "svelte";
  import type { RepairKit } from "../../../web/src/lib/account/repair-kit.ts";
  import { ApiFailure } from "../../../web/src/lib/api/index.ts";
  import { recoveryError } from "../../../web/src/lib/account/recovery-runtime.ts";
  import {
    REPAIR_CANCEL_REFUSED,
    REPAIR_CANCELLED,
    REPAIR_CANCELLED_RESTART,
    REPAIR_OVERDUE,
    REPAIR_OVERDUE_MS,
    repairInProgress,
  } from "../../../web/src/lib/ui/repair-text.ts";

  let {
    count,
    since,
    open,
    onrecheck,
    onrestart,
  }: {
    count: number;
    /** この状態を、このページが初めて観測した時刻（performance.now()）。 */
    since: number;
    /** キットで公開鎖を読み直して診断する。読めた（復旧は要らない）なら undefined。 */
    open: () => Promise<RepairKit | undefined>;
    onrecheck: () => void;
    /** 中止の後、このキットで新しい回を始める（キットの所有を渡す）。 */
    onrestart: (kit: RepairKit) => void;
  } = $props();

  let clock = $state(performance.now());
  let busy = $state(false);
  let refused = $state(false);
  let error = $state("");
  let cancelled = $state(false);
  let restart = $state.raw<RepairKit>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;

  const overdue = $derived(clock - since >= REPAIR_OVERDUE_MS);

  onMount(() => {
    timer = setInterval(() => {
      clock = performance.now();
    }, 1000);
  });

  onDestroy(() => {
    disposed = true;
    if (timer !== undefined) clearInterval(timer);
    restart?.free();
  });

  async function cancel() {
    if (busy) return;
    busy = true;
    refused = false;
    error = "";
    let kit: RepairKit | undefined;
    try {
      kit = await open();
      if (kit === undefined) {
        refused = true;
        return;
      }
      const found = await kit.discover();
      await kit.cancel(found.round);
      cancelled = true;
      if (await kit.canRestart(found.outside)) {
        if (disposed) return;
        restart = kit;
        kit = undefined;
      }
    } catch (cause) {
      // 通信の途絶は中止したか分からない。それ以外は、理由を推測せずに拒否の文だけを出す。
      if (cause instanceof ApiFailure && cause.code === "network") error = recoveryError(cause);
      else refused = true;
    } finally {
      kit?.free();
      busy = false;
    }
  }

  function begin() {
    const kit = restart;
    if (kit === undefined) return;
    restart = undefined;
    onrestart(kit);
  }
</script>

<section aria-labelledby="repair-pending-title">
  <h2 id="repair-pending-title">権限ログの復旧</h2>
  {#if cancelled}
    <p role="status">{REPAIR_CANCELLED}</p>
    {#if restart}
      <p>{REPAIR_CANCELLED_RESTART}</p>
      <p><button type="button" onclick={begin}>このキットで復旧を始める</button></p>
    {/if}
  {:else}
    <p class="warning" role="status">{repairInProgress(count)}</p>
    {#if overdue}
      <p class="error" role="alert">{REPAIR_OVERDUE}</p>
    {/if}
    {#if refused}
      <p class="error" role="alert">{REPAIR_CANCEL_REFUSED}</p>
    {/if}
    {#if error}
      <p class="error" role="alert">{error}</p>
    {/if}
    <p class="actions">
      {#if overdue}
        <button type="button" disabled={busy} onclick={() => void cancel()}>
          この復旧を中止する
        </button>
      {/if}
      <button type="button" class="secondary" disabled={busy} onclick={onrecheck}>
        もう一度確認する
      </button>
    </p>
  {/if}
</section>

<style>
  section {
    margin-top: 1.5rem;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.6rem;
  }

  button {
    display: inline-block;
    padding: 0.55rem 1rem;
    border: 1px solid transparent;
    border-radius: 0.4rem;
    background: #0b415c;
    color: white;
    font: inherit;
  }

  button:disabled {
    color: #415665;
    background: #e5edf2;
  }

  .secondary {
    background: white;
    color: #0b415c;
    border-color: #0b415c;
  }

  .warning,
  .error {
    padding: 0.65rem 0.9rem;
    border-radius: 0.4rem;
    background: #fff8e1;
  }

  .error {
    background: #fff1ed;
    color: #8c2721;
  }
</style>

<script lang="ts">
  // F9 の回の状態（docs/i6-log-repair.md「L73 の画面」）。認証済みの端末一覧の `repair_target_count` だけを根拠にする。
  // 通知だけでは失効済み・復旧済みと言わない。`list` は端末一覧の画面で、中止の案内まで出す。
  import { resolve } from "$app/paths";
  import { kitOrigin } from "../../account/recovery-runtime.ts";
  import { REPAIR_CANCEL_GUIDE, repairInProgress, repairStarted } from "../repair-text.ts";

  let { count, mode }: { count: number; mode: "banner" | "list" } = $props();
</script>

<section class="repair" aria-label="アカウントの復旧">
  {#if mode === "banner"}
    <p role="status">{repairStarted(count)}</p>
    <p><a href={resolve("/devices")}>端末一覧で復旧の状況を確認する</a></p>
  {:else}
    <p role="status">{repairInProgress(count)}</p>
    <p>{REPAIR_CANCEL_GUIDE}</p>
    <p>
      <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- 別オリジン（復旧キットのページ） -->
      <a href={kitOrigin} rel="noopener noreferrer">復旧キットのページを開く</a>
    </p>
  {/if}
</section>

<style>
  .repair {
    margin: 0 0 1rem;
    padding: 0.75rem 1rem;
    border-radius: 0.6rem;
    background: #fff8e1;
    border: 1px solid #f1d58a;
    overflow-wrap: anywhere;
  }

  .repair p {
    margin: 0.25rem 0;
  }
</style>

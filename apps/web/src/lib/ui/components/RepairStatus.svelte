<script lang="ts">
  // F9 の回の状態（docs/i6-log-repair.md「L73 の画面」）。認証済みの端末一覧の `repair_target_count` だけを根拠にする。
  // 通知だけでは失効済み・復旧済みと言わない。`list` は端末一覧の画面で、中止の案内まで出す。
  // 「記録をまだ確認できない」は、この端末がログの読取りの失敗を観測したとき（`unreadable`）だけ言う（L129・L73）。
  import { resolve } from "$app/paths";
  import { kitOrigin } from "../../account/recovery-runtime.ts";
  import { REPAIR_CANCEL_GUIDE, repairInProgress, repairStarted } from "../repair-text.ts";

  let {
    count,
    mode,
    unreadable = false,
  }: { count: number; mode: "banner" | "list"; unreadable?: boolean } = $props();
</script>

<section class="warning repair" aria-label="アカウントの復旧">
  {#if mode === "banner"}
    <p role="status">{repairStarted(count)}</p>
    <p><a href={resolve("/devices")}>端末一覧で復旧の状況を確認する</a></p>
  {:else}
    <p role="status">{unreadable ? repairInProgress(count) : repairStarted(count)}</p>
    <p>{REPAIR_CANCEL_GUIDE}</p>
    <p>
      <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- 別オリジン（復旧キットのページ） -->
      <a href={kitOrigin} rel="noopener noreferrer">復旧キットのページを開く</a>
    </p>
  {/if}
</section>

<style>
  /* 色と枠は app.css の .warning（暗い背景の上での注意の帯）に揃える。 */
  .repair {
    overflow-wrap: anywhere;
  }

  .repair p {
    margin: 0.25rem 0;
  }

  .repair a {
    color: inherit;
  }
</style>

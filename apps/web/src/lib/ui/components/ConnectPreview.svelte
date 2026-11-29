<script lang="ts">
  import type { NostrConnectInfo } from "../permissions.ts";
  import { describeRequested } from "../permissions.ts";
  import UnverifiedClient from "./UnverifiedClient.svelte";

  // 貼り付けと QR の読み取りが同じ表示を使う。ここでは接続を始めない。
  // `legacy`（版 1）は申告と権限の選び方をここで説明する。版 2 はテンプレートのカードの欄が申告を出す。
  let { info, legacy = true }: { info: NostrConnectInfo; legacy?: boolean } = $props();
</script>

<div class="notice">
  <p>クライアント:</p>
  <UnverifiedClient meta={info.meta} client={info.client} />
  <p class="muted">Relay: {info.relays.join("、")}</p>
  {#if legacy}
    <p>求めている内容（自己申告）: <strong>{describeRequested(info.requested)}</strong></p>
    <p>許す権限を選んで承認してください。初めは公開鍵を教えることだけです。</p>
  {:else}
    <p>まだつないでいません。内容を確かめて、つなぐ範囲を選んでから「つなぐ」を押してください。</p>
  {/if}
</div>

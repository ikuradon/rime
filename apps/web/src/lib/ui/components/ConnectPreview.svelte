<script lang="ts">
  import type { NostrConnectInfo } from "../permissions.ts";
  import UnverifiedClient from "./UnverifiedClient.svelte";

  // 貼り付けと QR の読み取りが同じ表示を使う。ここでは接続を始めない。
  // 申告（アプリが求めた操作）は、下のテンプレートのカードの欄が出す。
  let { info }: { info: NostrConnectInfo } = $props();
</script>

<div class="notice">
  <p>クライアント:</p>
  <UnverifiedClient meta={info.meta} client={info.client} />
  <p class="muted">Relay: {info.relays.join("、")}</p>
  <p class="muted">
    つないだ後も、アプリとのやりとりはこの Relay を通ります。Relay の運営者には、アプリと Rime
    の公開鍵と、やりとりの時刻が見えます。内容は見えません。
  </p>
  <p>まだつないでいません。内容を確かめて、つなぐ範囲を選んでから「つなぐ」を押してください。</p>
</div>

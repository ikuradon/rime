<script lang="ts">
  import type { NostrConnectInfo } from "../permissions.ts";
  import { describeRequested } from "../permissions.ts";
  import UnverifiedClient from "./UnverifiedClient.svelte";

  // 貼り付けと QR の読み取りが同じ表示を使う。ここでは接続を始めない。
  let { info }: { info: NostrConnectInfo } = $props();
</script>

<div class="notice">
  <p>クライアント:</p>
  <UnverifiedClient meta={info.meta} client={info.client} />
  <p class="muted">Relay: {info.relays.join("、")}</p>
  <p>求めている内容（自己申告）: <strong>{describeRequested(info.requested)}</strong></p>
  <p>許す権限を選んで承認してください。初めは公開鍵を教えることだけです。</p>
</div>

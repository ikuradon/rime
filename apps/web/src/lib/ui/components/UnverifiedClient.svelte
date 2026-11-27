<script lang="ts">
  import { shortKey, type ClientMeta } from "../client-meta.ts";

  let { meta, client }: { meta: ClientMeta; client: string } = $props();
</script>

<!-- 申告値は {} でテキストノードとして描画する。リンクにも HTML にもしない。 -->
<span>
  <strong>
    未検証のアプリ{#if meta.name !== null}『{meta.name}』{/if}
  </strong>
  <span class="muted mono"> · {shortKey(client)}</span>
  {#if meta.host !== null}
    <span class="muted"> · 未検証のサイト: <span class="mono">{meta.host}</span></span>
  {/if}
  <details>
    <summary>鍵を展開して照合する</summary>
    <span class="mono">{client}</span>
  </details>
</span>

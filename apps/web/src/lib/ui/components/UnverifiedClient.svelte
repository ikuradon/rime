<script lang="ts">
  import { shortKey, type ClientMeta } from "../client-meta.ts";
  import Icon from "./Icon.svelte";

  let {
    meta,
    client,
    open = false,
  }: { meta: ClientMeta; client: string; open?: boolean } = $props();

  // 目に見えない文字（ゼロ幅スペースなど、Unicode の Cf）。名前がそれだけなら名前なしとして扱い、
  // 混ざっているときは、見た目が同じ別の名前でありうることを添える（表示だけ。申告値は変えない）。
  const invisible = $derived(meta.name !== null && /\p{Cf}/u.test(meta.name));
  const shown = $derived(meta.name !== null && /[^\p{Cf}\s]/u.test(meta.name) ? meta.name : null);
</script>

<!-- 申告値は {} でテキストノードとして描画する。リンクにも HTML にもしない。 -->
<span class="unv">
  <span class="tagu"><Icon name="info" size="s" />未検証のアプリ</span>
  {#if shown !== null}<span class="nm">『{shown}』</span>{/if}
  <span class="ck">C {shortKey(client)}</span>
  {#if invisible}<span class="chip warn">目に見えない文字を含む名前</span>{/if}
</span>
{#if meta.host !== null}
  <span class="muted small host">未検証のサイト: <span class="mono">{meta.host}</span></span>
{/if}
<details {open}>
  <summary>鍵を展開して照合する</summary>
  <p class="keybox">{client}</p>
</details>

<style>
  .host {
    display: block;
    margin-top: 0.3rem;
  }
</style>

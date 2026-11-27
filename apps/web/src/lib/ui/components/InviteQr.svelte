<script lang="ts">
  import { asset } from "$app/paths";
  import { renderQr } from "../../qr/render.ts";

  let { value }: { value: string } = $props();
  let holder: HTMLDivElement | undefined = $state();
  let failed = $state(false);

  // 描くのは value が変わったときだけ。外れるとき（期限切れ）は要素ごと消す。
  $effect(() => {
    const target = holder;
    if (target === undefined) return;
    try {
      target.replaceChildren(renderQr(value));
      failed = false;
    } catch {
      target.replaceChildren();
      failed = true;
    }
    return () => {
      target.replaceChildren();
    };
  });
</script>

<div class="qr" bind:this={holder}></div>
{#if failed}<p class="muted">QR コードにできませんでした。下のコードを使ってください。</p>{/if}
<p class="muted">
  QR の生成には qrcode-generator 2.0.4（MIT）を使っています。<a
    href={asset("THIRD_PARTY_LICENSES.txt")}
  >
    ライセンス
  </a>
</p>

<style>
  .qr {
    width: min(100%, 20rem);
    margin: 0 auto 1rem;
  }
  .qr :global(svg) {
    display: block;
    width: 100%;
    height: auto;
  }
</style>

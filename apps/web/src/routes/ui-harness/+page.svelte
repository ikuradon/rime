<script module lang="ts">
  declare const RIME_UI_HARNESS: boolean;
</script>

<script lang="ts">
  // 試しのページの中身は、試験用のビルドだけに入れる（製品のビルドでは、このルートは 404 で中身が無い）。
  const harness = RIME_UI_HARNESS ? import("./Harness.svelte") : undefined;
</script>

{#if harness !== undefined}
  {#await harness then { default: Harness }}
    <Harness />
  {/await}
{/if}

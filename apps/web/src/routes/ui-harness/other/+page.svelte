<script module lang="ts">
  declare const RIME_UI_HARNESS: boolean;
</script>

<script lang="ts">
  const other = RIME_UI_HARNESS ? import("../HarnessOther.svelte") : undefined;
</script>

{#if other !== undefined}
  {#await other then { default: Other }}
    <Other />
  {/await}
{/if}

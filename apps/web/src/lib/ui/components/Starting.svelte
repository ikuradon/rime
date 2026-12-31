<script lang="ts">
  // 起動を待つ画面の文。待ちが続くとき（保存が答えるかを尋ね始めるのと同じ長さ）は、記録への道も出す（t580）。
  import { onMount } from "svelte";
  import { app } from "../app.svelte.ts";
  import { PAGE_READ_MS } from "../storage-stall.ts";
  import DiagnosticsLink from "./DiagnosticsLink.svelte";

  let lasting = $state(false);
  onMount(() => {
    const timer = setTimeout(() => (lasting = true), PAGE_READ_MS);
    return () => {
      clearTimeout(timer);
    };
  });
</script>

<p role="status">{app.loadingMessage}</p>
{#if lasting}<DiagnosticsLink />{/if}

<script lang="ts">
  // シートの中身の部品の寿命を数える（拒否した戻るで外れないことを確かめる）。
  import { onMount, type Snippet } from "svelte";
  import { harness } from "./harness-state.svelte.ts";

  let { children }: { children: Snippet } = $props();

  onMount(() => {
    harness.mounts += 1;
    return () => {
      harness.unmounts += 1;
    };
  });
</script>

{@render children()}

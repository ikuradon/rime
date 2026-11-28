<script lang="ts">
  import { ICONS, type IconName } from "../icons.ts";

  // 飾りのアイコン。意味は隣の文字が持つので、読み上げからは外す。
  let { name, size = "" }: { name: IconName; size?: "" | "s" | "l" } = $props();
</script>

<svg class={`i ${size}`} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
  {#each ICONS[name] as shape, index (index)}
    <svelte:element this={shape.tag} {...shape.attrs} />
  {/each}
</svg>

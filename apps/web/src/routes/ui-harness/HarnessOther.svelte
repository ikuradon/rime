<script lang="ts">
  import { resolve } from "$app/paths";
  import { harness } from "./harness-state.svelte.ts";
</script>

<main>
  <h1>別のルート</h1>
  <p data-testid="other-lifetime">ページの寿命の中止: {harness.lifetimeAborts}</p>
  <p><a href={resolve("/ui-harness")}>試しのページへ</a></p>
</main>

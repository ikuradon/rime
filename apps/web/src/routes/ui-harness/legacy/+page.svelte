<script module lang="ts">
  declare const RIME_UI_HARNESS: boolean;
</script>

<script lang="ts">
  // 古い URL（`/connect` → `/clients?sheet=connect` の形）の試し: 置き換えでシートのある URL へ移る。
  import { onMount } from "svelte";
  import { goto } from "$app/navigation";
  import { resolve } from "$app/paths";

  onMount(() => {
    if (RIME_UI_HARNESS) void goto(resolve("/ui-harness?sheet=input"), { replace: true });
  });
</script>

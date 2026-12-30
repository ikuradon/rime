<script lang="ts">
  // 端末の準備ができていない画面の文。サーバーに届かずに起動できなかったとき（`failed`）は、登録済みでないとは言わない。
  import { app } from "../app.svelte.ts";
  import { SERVER_TROUBLE } from "../server-status.svelte.ts";
  import DiagnosticsLink from "./DiagnosticsLink.svelte";

  // `link`: 起動できなかったときに、記録への道を出すか（画面が自分で出しているときは `false`）。
  let { text = "登録済みの端末でだけ使えます。", link = true }: { text?: string; link?: boolean } =
    $props();
  const trouble = $derived(
    app.server.trouble === undefined ? undefined : SERVER_TROUBLE[app.server.trouble],
  );
</script>

{#if app.phase !== "failed"}
  <p class="notice">{text}</p>
{:else if trouble === undefined}
  <p class="error" role="alert">{app.failure}</p>
{:else}
  <p class="warning" role="alert">
    <span class="note-title">{trouble.title}</span>
    {trouble.body}
  </p>
{/if}
{#if link && app.phase === "failed"}<DiagnosticsLink />{/if}

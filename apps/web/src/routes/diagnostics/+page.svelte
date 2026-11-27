<script lang="ts">
  import { onMount } from "svelte";
  import { Connection } from "../../lib/storage/connection.ts";
  import { WorkerDiagnostics } from "../../lib/worker/diagnostics.ts";

  let output = $state("");
  let status = $state("");
  let db: Connection | undefined;

  async function refresh(): Promise<void> {
    if (db === undefined) return;
    try {
      const events = await new WorkerDiagnostics(db).read();
      output = events
        .map(
          ({ at, event, attempt, count }) =>
            `${new Date(at).toISOString()} ${attempt} ${event}${count === undefined ? "" : ` ×${count}`}`,
        )
        .join("\n");
      status = events.length === 0 ? "この端末に記録はありません。" : "";
    } catch {
      status = "この端末の記録を読めませんでした。";
    }
  }

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(output);
      status = "記録をコピーしました。";
    } catch {
      status = "記録欄のテキストを選択してコピーしてください。";
    }
  }

  onMount(() => {
    const connection = new Connection();
    db = connection;
    void refresh();
    return () => connection.close();
  });
</script>

<svelte:head><title>通知の診断 | Rime</title></svelte:head>

<main>
  <h1>通知の診断</h1>
  <p>この端末の通知と確認の記録（直近 128 件、UTC）</p>
  <div class="actions">
    <button type="button" onclick={refresh}>更新</button>
    <button type="button" onclick={copy} disabled={!output}>コピー</button>
  </div>
  <p role="status">{status}</p>
  {#if output}
    <pre aria-label="サービスワーカーの記録">{output}</pre>
  {/if}
</main>

<style>
  pre {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    user-select: text;
  }
</style>

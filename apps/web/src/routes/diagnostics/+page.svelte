<script lang="ts">
  // 通知の診断のページ（docs/ui-sheets.md 3.5）。直リンク・試験の通知の着地・アカウントが使えないときの入口で、
  // ページのまま残す。中身はシートと同じ部品（DiagnosticsPanel）。
  import DiagnosticsPanel from "./DiagnosticsPanel.svelte";
</script>

<svelte:head><title>通知の診断 | Rime</title></svelte:head>

<main>
  <h1>通知の診断</h1>
  <DiagnosticsPanel />
</main>

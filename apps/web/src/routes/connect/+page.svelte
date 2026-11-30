<script lang="ts">
  // `/connect` は `+page.ts` で `/clients?sheet=connect` に置き換わり、この部品は描かれない（docs/ui-sheets.md 3.5）。
  // 接続の中身（`ConnectPanel`）と状態（`ConnectFlow`）は、シートと同じものをここでも組み、今の画面の試験
  // （`page.svelte.spec.ts`）がシートの中身をそのまま確かめる。
  import ConnectPanel from "../../lib/ui/components/ConnectPanel.svelte";
  import { createConnectFlow } from "../../lib/ui/connect-flow.svelte.ts";

  const flow = createConnectFlow();
</script>

<svelte:head>
  <title>接続 | Rime</title>
</svelte:head>

<main>
  <h1>接続</h1>
  <ConnectPanel {flow} />
</main>

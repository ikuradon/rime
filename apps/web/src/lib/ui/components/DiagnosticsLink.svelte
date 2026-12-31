<script lang="ts">
  // 起動できない・終わらない画面から、この端末の記録への道（t580）。ホーム画面のアプリにはアドレスバーが無い。
  // 文書は読み込み直さない: つながらないときは Rime の画面ごと失う（t568）。`/diagnostics` は起動を待たない。
  import { resolve } from "$app/paths";
  import { unsupportedReason } from "../../platform/requirements.ts";

  // Safari のタブでは `/diagnostics` を開けない（`SAFARI_TAB_ROUTES`）。
  const tab = unsupportedReason(globalThis) === "install";
</script>

{#if !tab}
  <p><a href={resolve("/diagnostics")}>通知の診断</a>（この端末の記録を見ます）</p>
{/if}

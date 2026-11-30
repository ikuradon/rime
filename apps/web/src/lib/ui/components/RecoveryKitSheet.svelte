<script lang="ts">
  // 復旧キットのシート（docs/ui-sheets.md 1 章、模型 a13）。見るだけのシートで、ガードは無い（4.2）。
  // ホーム（`/?sheet=kit`）と端末のページ（`/devices?sheet=kit`）から開く。文は今の端末のページの文のまま。
  import { resolve } from "$app/paths";
  import { kitOrigin } from "../../account/recovery-runtime.ts";
  import type { SheetController } from "../sheet/controller.svelte.ts";
  import Icon from "./Icon.svelte";
  import Sheet from "./Sheet.svelte";

  let {
    controller,
    count,
    onDevicesPage = false,
  }: {
    controller: SheetController;
    /** 登録している復旧キットの数（有効と、失効の猶予の間）。一覧を読めていなければ `undefined`。 */
    count: number | undefined;
    /** 端末のページの上で開いた（端末の追加がこのページにある）。 */
    onDevicesPage?: boolean;
  } = $props();
</script>

<Sheet {controller} title="復旧キット">
  {#if count === 0}
    <p class="warning">
      <span class="note-title">まだありません</span>
      全端末を失うと鍵を取り戻せません。
    </p>
  {:else if count !== undefined}
    <p class="muted">登録している復旧キット: {count} 件</p>
  {/if}
  <p>
    キットは、全端末を失ったときの最後の手段です。別のオリジンのページでファイルを作り、安全な場所に保管してください。作り直すと、古いキットは
    72 時間後に失効します。
  </p>
  <p class="notice">
    <span class="note-title"><Icon name="info" size="s" /> 作り方</span>
    キットのページで「最初のキットを作る・作り直す」を選んでコードを作り、{onDevicesPage
      ? "このページ"
      : "端末のページ"}の「端末を追加する」で種類を「復旧キット」にして追加してください。
  </p>
  {#if !onDevicesPage}
    <p><a href={resolve("/devices")}>端末のページを開く</a></p>
  {/if}
  {#snippet footer()}
    <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- 別オリジン（復旧キットのページ） -->
    <a class="button" href={kitOrigin} target="_blank" rel="noopener noreferrer">
      キットのページを開く
    </a>
  {/snippet}
</Sheet>

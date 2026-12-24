<script lang="ts">
  // 復旧キットのシート（docs/ui-sheets.md 1 章、模型 a13）。見るだけのシートで、ガードは無い（4.2）。
  // ホーム（`/?sheet=kit`）と端末のページ（`/devices?sheet=kit`）から開く。
  // iPhone・iPad のホーム画面のアプリでは、リンクを出さない: キットのページが Rime の上に重なり、コードを Rime に
  // 貼るために閉じると、そのページの試みも消える。アドレスを写して Safari で開き、二つを並べて使ってもらう。
  import { resolve } from "$app/paths";
  import { kitOrigin } from "../../account/recovery-runtime.ts";
  import type { SheetController } from "../sheet/controller.svelte.ts";
  import { isAppleHomeScreenApp } from "../../platform/requirements.ts";
  import CopyButton from "./CopyButton.svelte";
  import Icon from "./Icon.svelte";
  import Sheet from "./Sheet.svelte";

  let {
    controller,
    count,
    making = false,
    onDevicesPage = false,
  }: {
    controller: SheetController;
    /** 登録している復旧キットの数（有効と、失効の猶予の間）。一覧を読めていなければ `undefined`。 */
    count: number | undefined;
    /** 作成中のキットがある（登録が開いていて、まだどちらの組も確定していない）。 */
    making?: boolean;
    /** 端末のページの上で開いた（端末の追加がこのページにある）。 */
    onDevicesPage?: boolean;
  } = $props();

  const inApp = isAppleHomeScreenApp(globalThis);
  const here = $derived(onDevicesPage ? "このページ" : "端末のページ");
  const adding = $derived(onDevicesPage ? "このシートを閉じて、このページ" : "端末のページ");
</script>

<Sheet {controller} title="復旧キット" {...inApp ? {} : { footer: link }}>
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
  {#if making}
    <p class="notice">
      <span class="note-title">作成中のキットがあります</span>
      今の状態は{here}の一覧で確かめてください。
    </p>
  {/if}
  {#if inApp}
    <div class="notice">
      <span class="note-title"><Icon name="info" size="s" /> 作り方</span>
      <ol>
        <li>下のアドレスをコピーし、Safari に貼り付けて開きます。</li>
        <li>Safari で「最初のキットを作る・作り直す」を選び、出たコードをコピーします。</li>
        <li>
          このアプリに戻り、{adding}の「端末を追加する」で種類を「復旧キット」にして、コードを貼り付けて追加します。
        </li>
        <li>数分以内に Safari のキットのページへ戻り、ファイルを保存して読み戻します。</li>
        <li>Rime に戻ります。Rime が前に出ている間に、登録を仕上げます。</li>
      </ol>
    </div>
    <p class="warning">
      <span class="note-title">終わるまで、キットのページのタブは閉じないでください</span>
      Rime のこの画面を閉じても、開き直すと続きます。タブを閉じると、新しいコードで最初からやり直しです。登録済みのパソコンがあれば、パソコンのブラウザで端末のページとこのアドレスを開いて、そこだけで作ることもできます。
    </p>
    <div>
      <span class="muted">キットのページのアドレス</span>
      <code class="address">{kitOrigin}</code>
      <CopyButton value={kitOrigin} label="アドレスをコピー" />
    </div>
  {:else}
    <p class="notice">
      <span class="note-title"><Icon name="info" size="s" /> 作り方</span>
      キットのページで「最初のキットを作る・作り直す」を選んでコードを作り、{adding}の「端末を追加する」で種類を「復旧キット」にして追加してください。追加したら、数分以内にキットのページへ戻ってファイルを保存し、読み戻します。
    </p>
    <p class="muted">
      Rime
      のこの画面を閉じても、開き直すと続きます。キットのページのタブは閉じないでください。閉じると、新しいコードで最初からやり直しです。スマートフォンで続けにくいときは、登録済みのパソコンがあれば、そのブラウザだけでも作れます。
    </p>
  {/if}
  {#if !onDevicesPage}
    <p><a href={resolve("/devices")}>端末のページを開く</a></p>
  {/if}
</Sheet>

{#snippet link()}
  <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- 別オリジン（復旧キットのページ） -->
  <a class="button" href={kitOrigin} target="_blank" rel="noopener noreferrer">
    キットのページを開く
  </a>
{/snippet}

<style>
  ol {
    margin: 0.4rem 0 0;
    padding-left: 1.4rem;
  }

  .address {
    display: block;
    margin: 0.3rem 0 0.5rem;
    overflow-wrap: anywhere;
    user-select: all;
  }
</style>

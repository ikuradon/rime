<script lang="ts">
  import { isDecryption } from "../../sync/shared-wire.ts";
  import { parsePermissionClaims, type PermissionTemplate } from "../../signer/templates.ts";
  import { templateCards } from "../confirm-view.ts";
  import { kindLabel } from "../kinds.ts";
  import { METHOD_LABELS } from "../permissions.ts";
  import Icon from "./Icon.svelte";

  /**
   * つなぐときのテンプレートのカード（共有の受信の確認と、QR・貼り付けの接続で同じもの）。
   * カードの中身は `templateCards`（＝署名器が付与に使う `expandTemplate`）から作る。ここでは付与しない。
   */
  let {
    requested,
    template = $bindable(),
    showClaims = true,
    legacy = false,
    name = "template",
    legend = "つなぐ範囲を選ぶ",
  }: {
    /** アプリの申告（`perms`）。無ければ null。 */
    requested: string | null | undefined;
    template: PermissionTemplate;
    /** 「アプリが求めた操作」の欄を出すか。 */
    showClaims?: boolean;
    /** 従来の方式（版 1）。選んだ種類のほかは確認ではなく拒否になるので、説明を変える。 */
    legacy?: boolean;
    /** ラジオの組の名前。同じ画面に二つ出すときに分ける。 */
    name?: string;
    /** ラジオの組の見出し（読み上げでの名前）。 */
    legend?: string;
  } = $props();

  const claims = $derived(parsePermissionClaims(requested ?? null));
  const cards = $derived(templateCards(requested));
</script>

{#if showClaims}
  <h2 class="section">アプリが求めた操作（自己申告）</h2>
  {#if !claims.declared}
    <!-- 申告が無いことを「申告なし」の一語にしない（「何も求めていない」とも「許可なし」とも読めるため）。 -->
    <p class="muted small" data-testid="no-claims">
      このアプリは、求める操作を申告していません。下のテンプレートの範囲をそのまま使います。
    </p>
  {:else if claims.signKinds.length === 0 && !claims.anySign && claims.crypto.length === 0}
    <p class="muted small" data-testid="no-claims">
      申告はありましたが、Rime
      が自動にできる操作は含まれていません。どのテンプレートでも、自動署名の許可は追加しません。
    </p>
  {:else}
    <ul class="list">
      {#if claims.signKinds.length > 0}
        <li>
          <span class="ic"><Icon name="note" /></span>
          <span class="tx">
            <b>署名 kind {claims.signKinds.join("、")}</b>
            <span>{claims.signKinds.map(kindLabel).join("、")}</span>
          </span>
        </li>
      {/if}
      {#if claims.anySign}
        <li>
          <span class="ic"><Icon name="note" /></span>
          <span class="tx">
            <b>署名（種類の指定なし）</b>
            <span>下のテンプレートの範囲をそのまま使います</span>
          </span>
        </li>
      {/if}
      {#each claims.crypto as method (method)}
        <li>
          <span class="ic"><Icon name="key" /></span>
          <span class="tx">
            {#if legacy}
              <b>{METHOD_LABELS[method]}（許可しません）</b>
              <span>
                従来の方式では、暗号化・復号は許可しません（許可するのは、公開鍵を教えることと、テンプレートで選んだ署名だけです）
              </span>
            {:else}
              <b>{METHOD_LABELS[method]}（初回確認）</b>
              <span>初めて使うときに、あらためて確認します</span>
            {/if}
          </span>
        </li>
      {/each}
    </ul>
    {#if !legacy && claims.crypto.some((method) => isDecryption(method))}
      <!-- 申告は、選ぶ場所への案内だけに使う。ここでは許可も、選んだ状態にもしない。 -->
      <p class="muted small" data-testid="dm-claim">
        DM を読むことは、ここでは許可しません。DM
        のアプリなら、つないだ後に「アプリ」のこのアプリの画面で、「DM をすべて読む」を選べます。
      </p>
    {/if}
  {/if}
{/if}
<fieldset class="choices">
  <legend>{legend}</legend>
  {#each cards as card (card.id)}
    <label class="choice">
      <input type="radio" {name} value={card.id} bind:group={template} />
      <span class="tx">
        <b>
          {card.label}
          {#if card.recommended}<span class="chip vio">おすすめ</span>{/if}
          <!-- 選んだカードは、枠の色だけでなく文字でも示す。 -->
          {#if template === card.id}<span class="chip ok picked" aria-hidden="true">
              選択中
            </span>{/if}
        </b>
        <span>{card.summary}</span>
        <span class="grants">{card.grants}</span>
      </span>
    </label>
  {/each}
</fieldset>
{#if legacy}
  <p class="muted small" data-testid="legacy-template-note">
    従来の方式（版 1）です。選んだテンプレートの種類だけを確認なしで署名し、ほかの種類は<strong>
      断ります
    </strong>。許可は、あとから「アプリ」で変えられます。
  </p>
{:else}
  <p class="muted small">
    どのテンプレートでも、プロフィール・フォロー・削除・Relay 一覧・ウォレットなどは<strong>
      毎回確認
    </strong>します。許可は、あとから「アプリ」で変えられます。
  </p>
{/if}

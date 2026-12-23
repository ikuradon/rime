<script lang="ts">
  // oxlint-disable import/max-dependencies -- 接続のシートの部品。範囲の選択と、つながった後の案内の import がある
  // bunker URI（版 2。docs/ui-sheets.md 4.5）: 許す範囲を選ぶ → 作る → 貼り付けたアプリが確認なしでつながる。
  import { resolve } from "$app/paths";
  import { bunkerMinutes, remainingText } from "../bunker-status.ts";
  import { clientUrl } from "../client-link.ts";
  import { NO_META } from "../client-meta.ts";
  import { parsePermissionClaims } from "../../signer/templates.ts";
  import { isDecryption } from "../../sync/shared-wire.ts";
  import { templateCards } from "../confirm-view.ts";
  import type { ConnectFlow } from "../connect-flow.svelte.ts";
  import { FILE_EXCEPTION, REPLACES_SCOPE, scopeText } from "../scope-text.ts";
  import CopyBox from "./CopyBox.svelte";
  import TemplateChoice from "./TemplateChoice.svelte";
  import UnverifiedClient from "./UnverifiedClient.svelte";

  let {
    flow,
    onClient,
  }: {
    flow: ConnectFlow;
    /** つながったアプリの詳細を、ページを移らずに出す（接続アプリの一覧の上のシート）。 */
    onClient?: (client: string) => void;
  } = $props();

  const issued = $derived(flow.bunkerIssued);
  const status = $derived(issued?.status);
  const cards = templateCards(null);
  const chosen = $derived(cards.find((card) => card.id === flow.bunkerTemplate));
  const granted = $derived(cards.find((card) => card.id === issued?.template));

  $effect(() => flow.watchBunker());

  // URI を作るボタンも取り消すボタンも欄の下の端にある。中身が替わったら、URI や結果のある上の端を見せる
  // （nostrconnect:// を貼っている途中は動かさない）。
  let top = $state<HTMLElement>();
  const shown = $derived(flow.bunker === "" ? status?.kind : "uri");
  let before: string | undefined;
  $effect(() => {
    if (shown !== undefined && shown !== before && flow.pasted === "")
      top?.scrollIntoView({ block: "start" });
    before = shown;
  });
</script>

<div bind:this={top} class="top"></div>
{#if flow.bunker !== ""}
  <CopyBox label="bunker URI" value={flow.bunker} />
  <p>Nostr クライアントの「リモート署名器でログイン」に貼り付けてください。</p>
  <p data-testid="bunker-scope">
    <b>この URI で許す範囲: {granted?.label}</b><br />{granted?.grants}
  </p>
  <p class="warning">
    期限までにこの URI
    を見た人は、確認なしで、この範囲でつなげます。範囲に投稿やリアクションがあれば、あなたの名前で投稿もできます。人に見せたり、公開の場に貼ったりしないでください。
  </p>
  <p role="status" data-testid="bunker-status">
    アプリの接続を待っています{#if status?.kind === "waiting"}（{remainingText(
        status.remaining,
      )}）{/if}。
  </p>
  <p class="muted">
    シートを閉じても、URI
    は期限まで使えますが、もう表示しません。使わないときは、閉じる前に取り消してください。閉じた後は、新しい
    URI を作ると、前の URI は使えなくなります。
  </p>
  <div class="actions">
    <button
      type="button"
      class="secondary"
      disabled={flow.busy}
      onclick={() => {
        void flow.cancelBunker();
      }}
    >
      この URI を取り消す
    </button>
  </div>
{:else}
  {#if status !== undefined}
    <div role="status" data-testid="bunker-status">
      {#if status.kind === "connecting"}
        <p class="notice">アプリがこの URI を使いました。接続を確かめています…</p>
      {:else if status.kind === "connected"}
        {@const { client, display, permissions } = status.pairing}
        <div class="success">
          <p>アプリがつながりました。アプリの名前とサイトは自己申告です。</p>
          <UnverifiedClient meta={display?.clientMetadata ?? NO_META} {client} />
          <p>{scopeText(permissions)}</p>
          <p>{FILE_EXCEPTION}</p>
          {#if parsePermissionClaims(display?.requestedPermissions ?? null).crypto.some( (method) => isDecryption(method) )}
            <p data-testid="dm-claim">
              このアプリは、DM を読むことも求めています。まだ許可していません。DM
              のアプリなら、下の「許可を見る・切断する」から「DM をすべて読む」を選べます。
            </p>
          {/if}
          <p>
            <a
              href={resolve(clientUrl(client))}
              onclick={(event) => {
                if (onClient === undefined) return;
                event.preventDefault();
                onClient(client);
              }}
            >
              許可を見る・切断する
            </a>
          </p>
        </div>
      {:else if status.kind === "expired"}
        <p class="notice">
          この URI
          は期限が切れました。使うときは、作り直してください。期限の後に貼ると、つながったように見えても、つながっているアプリの許可は替わりません。
        </p>
      {:else if flow.bunkerCancelled}
        <p class="notice">
          この URI
          を取り消しました。この後に貼ると、つながったように見えても、つながっているアプリの許可は替わりません。
        </p>
      {:else}
        <p class="notice">
          この URI はもう使えません。つないだアプリは「接続アプリ」で確かめられます。
        </p>
      {/if}
    </div>
  {/if}
  <p class="muted">
    先に、アプリに許す範囲を選びます。作った URI は {bunkerMinutes} 分だけ、一つのアプリに一回だけ使えます。貼り付けたアプリは、確認なしでこの範囲でつながります。{REPLACES_SCOPE}新しく作ると、前の
    URI は使えなくなります。
  </p>
  <TemplateChoice
    requested={null}
    showClaims={false}
    name="bunker-template"
    legend="bunker URI で許す範囲を選ぶ"
    bind:template={flow.bunkerTemplate}
  />
  <p class="muted small" data-testid="file-exception">{FILE_EXCEPTION}</p>
  <div class="actions stack">
    <button
      type="button"
      class="two"
      disabled={flow.busy || flow.bunkerPending}
      onclick={() => {
        void flow.makeBunker();
      }}
    >
      <span>bunker URI を作る（{chosen?.label}）</span>
      <small>{chosen?.grants}</small>
    </button>
  </div>
{/if}

<style>
  /* シートの見出しの帯に隠れない位置で止める。 */
  .top {
    scroll-margin-top: 4rem;
  }
</style>

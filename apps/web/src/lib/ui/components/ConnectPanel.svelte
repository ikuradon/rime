<script lang="ts">
  // oxlint-disable import/max-dependencies -- 接続のシートの部品。各段階の部品と、シートの中の承認（4.5）の import がある
  // アプリをつなぐ（docs/ui-sheets.md 1 章、模型 a02・a03）: bunker URI を作る・nostrconnect:// を貼る・QR を読む →
  // テンプレート → つなぐ。`controller` を渡すとシート（`/?sheet=connect`・`/clients?sheet=connect`）で出す。
  // 「つなぐ」は今の画面と同じく、アプリの表示とテンプレートのカードの後に置く（読んでから選ぶ。下の帯に固定しない）。
  // 状態と送信は、ページが持つ `ConnectFlow`（シートを閉じても残る）。
  import { app } from "../app.svelte.ts";
  import { BUNKER_PENDING_NOTICE, type ConnectFlow } from "../connect-flow.svelte.ts";
  import { templateCards } from "../confirm-view.ts";
  import type { SheetController } from "../sheet/controller.svelte.ts";
  import ConnectApproval from "./ConnectApproval.svelte";
  import ConnectPreview from "./ConnectPreview.svelte";
  import ConnectResults from "./ConnectResults.svelte";
  import CopyBox from "./CopyBox.svelte";
  import QrScanner from "./QrScanner.svelte";
  import Sheet from "./Sheet.svelte";
  import TemplateChoice from "./TemplateChoice.svelte";

  let {
    flow,
    controller,
    onList,
  }: {
    flow: ConnectFlow;
    controller?: SheetController;
    /** 接続アプリの一覧の上のシート: 結果の文の「接続一覧」で、シートを閉じる（一覧へ移らない。差し戻し 1 の F3）。 */
    onList?: () => void;
  } = $props();

  const sessionText = {
    absent: "一覧にこのアプリの接続はありません。",
    known: "サーバーの接続一覧に登録されています。",
    logged_out: "接続一覧ではログアウト済みです。",
    blocked: "接続一覧ではブロックされています。",
  };

  const chosen = $derived(
    flow.confirmed === undefined
      ? undefined
      : templateCards(flow.confirmed.info.requestedRaw).find((card) => card.id === flow.template),
  );
  const ready = $derived(app.phase === "ready");

  // 保存した結果の照会は、この画面を開いている間だけ（今の `/connect` と同じ。差し戻し 1 の F4）。
  $effect(() => flow.watchResults());

  // シートを閉じたら（部品が外れたら）、最初の段階に戻す。送信と結果はページに残る。
  $effect(() => () => {
    if (controller !== undefined) flow.sheetClosed();
  });
</script>

{#snippet body()}
  {#if !ready}
    <p class="notice">登録済みの端末でだけ使えます。</p>
  {:else}
    {#if flow.error}<p class="error" role="alert">{flow.error}</p>{/if}
    {#if flow.outcome !== undefined}
      <p
        class={flow.outcome.tone}
        role={flow.outcome.tone === "error" ? "alert" : "status"}
        data-testid="connect-outcome"
      >
        {flow.outcome.text}
      </p>
    {/if}

    <section class="card">
      <h3>bunker URI を作る</h3>
      <p class="muted">
        Nostr クライアントの「リモート署名器でログイン」に貼り付けます。URI に含まれる secret
        は一回しか使えません。 使い終わったら、必要なときに作り直してください。
      </p>
      <div class="actions">
        <button
          type="button"
          onclick={() => {
            void flow.makeBunker();
          }}
          disabled={flow.busy || flow.bunkerPending}
        >
          bunker URI を作る
        </button>
      </div>
      {#if flow.bunkerPending && !flow.busy}
        <p class="notice" role="status" data-testid="bunker-pending">{BUNKER_PENDING_NOTICE}</p>
      {/if}
      {#if flow.bunker !== ""}
        <CopyBox label="bunker URI" value={flow.bunker} />
        <p class="warning">この URI を人に見せたり、公開の場に貼ったりしないでください。</p>
        {#if controller !== undefined}
          <p class="muted">
            閉じると、この URI はもう表示しません。使う前に閉じたときは、作り直してください。
          </p>
        {/if}
      {/if}
      <!-- 版 2 のシートだけ: この URI からの接続の要求を、ここで承認する（docs/ui-sheets.md 4.5）。 -->
      {#if controller !== undefined && flow.bunkerBinding !== undefined}
        {@const binding = flow.bunkerBinding}
        {#key binding.tag}
          <ConnectApproval
            {flow}
            account={binding.account}
            secret={binding.secret}
            tag={binding.tag}
          />
        {/key}
      {/if}
    </section>

    <section class="card">
      <h3>クライアントのコード（nostrconnect://）でつなぐ</h3>
      {#if flow.shared && !flow.outboundEnabled}
        <p class="notice" data-testid="outbound-unavailable">
          この版では、QR・貼り付けでの接続はまだ使えません。アプリの「リモート署名器でログイン」に、上で作った
          bunker URI を貼り付けてつないでください。
        </p>
      {:else}
        <ConnectResults {flow} {...onList === undefined ? {} : { onList }} />
        <p class="muted">
          クライアントが出した nostrconnect:// を貼り付けると、この端末から接続を始めます。
        </p>
        <label for="nc">nostrconnect://</label>
        <textarea
          id="nc"
          class="connect-paste"
          bind:value={flow.pasted}
          oninput={() => {
            flow.edited();
          }}
          spellcheck="false"
          rows="3"
          disabled={flow.scanning}
          placeholder="nostrconnect://…"></textarea>
        {#if flow.scanning}
          <QrScanner
            onText={(text) => {
              flow.scanned(text);
            }}
            pasteHint="下の欄にコードを貼り付けてください。"
            onFailure={(message) => {
              flow.scanFailed(message);
            }}
            onCancel={() => {
              flow.scanning = false;
            }}
          />
        {/if}
        <div class="actions">
          <button
            type="button"
            class="secondary"
            onclick={() => {
              flow.startScan();
            }}
            disabled={flow.busy || flow.scanning}
          >
            QR を読み取る
          </button>
          <button
            type="button"
            class="secondary"
            onclick={() => {
              flow.inspect();
            }}
            disabled={flow.busy || flow.scanning || flow.pasted.trim() === ""}
          >
            内容を確かめる
          </button>
        </div>
        {#if flow.confirmed !== undefined}
          {@const info = flow.confirmed.info}
          <ConnectPreview {info} />
          <!-- 読み取り・貼り付けだけでは接続しない。カードを選んでから「つなぐ」（5.5、オーナーの決定 3）。 -->
          {#key flow.confirmed.id}
            <TemplateChoice
              requested={info.requestedRaw}
              legacy={!flow.shared}
              bind:template={flow.template}
            />
          {/key}
          {#if flow.shared && flow.canReview(flow.targetStatus)}
            <button
              type="button"
              class="secondary"
              disabled={flow.busy}
              onclick={() => {
                void flow.reviewConnection();
              }}
            >
              接続一覧から今の状態を確認
            </button>
          {/if}
          {#if flow.reviewed !== undefined}
            <p class="notice" role="status">{sessionText[flow.reviewed.state]}</p>
          {:else if flow.reviewUnavailable}
            <p class="notice" role="status">現在の接続状態を確認できません。</p>
          {/if}
          <div class="actions stack">
            {#if flow.mayApprove}
              <button
                type="button"
                class="two"
                disabled={flow.busy}
                onclick={() => {
                  void flow.connect();
                }}
              >
                <span>
                  {flow.reviewed === undefined ? "つなぐ" : "新しい接続を承認"}（{chosen?.label}）
                </span>
                <small>{chosen?.grants}</small>
              </button>
            {/if}
            <button
              type="button"
              class="secondary"
              disabled={flow.busy}
              onclick={() => {
                flow.discard();
              }}
            >
              やめる
            </button>
          </div>
        {/if}
      {/if}
    </section>
  {/if}
{/snippet}

{#if controller === undefined}
  {@render body()}
{:else}
  <Sheet {controller} title="アプリをつなぐ">
    {@render body()}
  </Sheet>
{/if}

<style>
  /* キーボードが出て欄が見える位置へ送られるとき（docs/ui-sheets.md 2.4）、下の「QR を読み取る」「内容を確かめる」も
     見えるように、欄の下にボタンの帯の分の余白を取る（`scrollIntoView` は scroll-margin を守る）。 */
  .connect-paste {
    scroll-margin-bottom: 8rem;
  }
</style>

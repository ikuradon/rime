<script lang="ts">
  // oxlint-disable import/max-dependencies -- 接続の画面の配線の入口。読み取り・確認・両方の版の付与の部品の import がある
  import { app } from "../../lib/ui/app.svelte.ts";
  import CopyBox from "../../lib/ui/components/CopyBox.svelte";
  import ConnectPreview from "../../lib/ui/components/ConnectPreview.svelte";
  import PermissionEditor from "../../lib/ui/components/PermissionEditor.svelte";
  import QrScanner from "../../lib/ui/components/QrScanner.svelte";
  import TemplateChoice from "../../lib/ui/components/TemplateChoice.svelte";
  import { templateCards } from "../../lib/ui/confirm-view.ts";
  import { describeError } from "../../lib/ui/messages.ts";
  import {
    MINIMAL_PERMISSIONS,
    readNostrConnect,
    type NostrConnectInfo,
  } from "../../lib/ui/permissions.ts";
  import { pageSigner } from "../../lib/ui/signer.ts";
  import type { OutboundGrant } from "../../lib/signer/index.ts";
  import type { PermissionTemplate } from "../../lib/signer/templates.ts";

  let bunker = $state("");
  let error = $state("");
  let notice = $state("");
  let busy = $state(false);
  let pasted = $state("");
  let scanning = $state(false);
  // 確認した URI と、その表示内容を一緒に持つ。入力を変えたら破棄する。
  // `id` は確認ごとに変わり、権限の編集状態を確認の対象に結び付ける。
  let confirmed = $state<{ id: number; uri: string; info: NostrConnectInfo } | undefined>();
  let confirmations = 0;
  // 共有（API 版 2）は、カードを選んでから「つなぐ」（付与は署名器が同じテンプレートを展開する）。
  // 従来（版 1）は、今までどおりメソッドと kind の範囲を選ぶ。
  const shared = $derived(app.account?.api.protocol === 2);
  let template = $state<PermissionTemplate>("minimal");
  const chosen = $derived(
    confirmed === undefined
      ? undefined
      : templateCards(confirmed.info.requestedRaw).find((card) => card.id === template),
  );

  function confirm(uri: string, info: NostrConnectInfo): void {
    // 確認の対象が変わったら、テンプレートの選択も既定（最小）に戻す。
    template = "minimal";
    confirmed = { id: (confirmations += 1), uri, info };
  }

  async function makeBunker(): Promise<void> {
    const account = app.account;
    if (account === undefined || busy) return;
    busy = true;
    error = "";
    bunker = "";
    try {
      bunker = await pageSigner(account).createBunkerUri();
    } catch (cause) {
      error = describeError(cause);
    } finally {
      busy = false;
    }
  }

  function inspect(): void {
    // 読み取り中は貼り付けの確認をしない（確認の対象は一つだけ）。
    if (scanning) return;
    error = "";
    notice = "";
    const uri = pasted.trim();
    const info = readNostrConnect(uri);
    if (info === null) confirmed = undefined;
    else confirm(uri, info);
    if (info === null) {
      error =
        "nostrconnect:// の形式ではありません。クライアントが出したコードをそのまま貼ってください。";
    }
  }

  function startScan(): void {
    if (busy || scanning) return;
    error = "";
    notice = "";
    confirmed = undefined;
    scanning = true;
  }

  // 読んだ文字列は検査だけに使い、記録も遷移もしない。確認するまで接続は始めない。
  function scanned(text: string): void {
    if (!scanning) return;
    scanning = false;
    const info = readNostrConnect(text);
    if (info === null) {
      error =
        "接続用の QR コード（nostrconnect://）ではありません。下の欄にコードを貼り付けてください。";
      return;
    }
    pasted = text;
    confirm(text, info);
  }

  async function connect(grant: OutboundGrant): Promise<void> {
    const account = app.account;
    const target = confirmed;
    if (account === undefined || target === undefined || busy) return;
    // 承認は送信の開始時に消費する。失敗の後は改めて内容を確認してから承認する。
    confirmed = undefined;
    busy = true;
    error = "";
    try {
      const result = await pageSigner(account).connectOutbound(target.uri, grant);
      if (result.kind === "completed") {
        notice = "つながりました。クライアントの画面で確かめてください。";
        pasted = "";
      } else {
        error =
          "つなげませんでした。クライアントの Relay に届かなかった可能性があります。もう一度試す場合は、内容を確かめ直してから承認してください。";
      }
    } catch (cause) {
      error = describeError(cause);
    } finally {
      busy = false;
    }
  }
</script>

<svelte:head>
  <title>接続 | Rime</title>
</svelte:head>

<main>
  <h1>接続</h1>

  {#if app.phase !== "ready"}
    <p class="notice">登録済みの端末でだけ使えます。</p>
  {:else}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#if notice}<p class="success" role="status">{notice}</p>{/if}

    <section class="card">
      <h2>bunker URI を作る</h2>
      <p class="muted">
        Nostr クライアントの「リモート署名器でログイン」に貼り付けます。URI に含まれる secret
        は一回しか使えません。 使い終わったら、必要なときに作り直してください。
      </p>
      <div class="actions">
        <button type="button" onclick={makeBunker} disabled={busy}>bunker URI を作る</button>
      </div>
      {#if bunker !== ""}
        <CopyBox label="bunker URI" value={bunker} />
        <p class="warning">この URI を人に見せたり、公開の場に貼ったりしないでください。</p>
      {/if}
    </section>

    <section class="card">
      <h2>クライアントのコード（nostrconnect://）でつなぐ</h2>
      <p class="muted">
        クライアントが出した nostrconnect:// を貼り付けると、この端末から接続を始めます。
      </p>
      <label for="nc">nostrconnect://</label>
      <textarea
        id="nc"
        bind:value={pasted}
        oninput={() => {
          confirmed = undefined;
        }}
        spellcheck="false"
        rows="3"
        disabled={scanning}
        placeholder="nostrconnect://…"></textarea>
      {#if scanning}
        <QrScanner
          onText={scanned}
          pasteHint="下の欄にコードを貼り付けてください。"
          onFailure={(message) => {
            scanning = false;
            error = message;
          }}
          onCancel={() => {
            scanning = false;
          }}
        />
      {/if}
      <div class="actions">
        <button type="button" class="secondary" onclick={startScan} disabled={busy || scanning}>
          QR を読み取る
        </button>
        <button
          type="button"
          class="secondary"
          onclick={inspect}
          disabled={busy || scanning || pasted.trim() === ""}
        >
          内容を確かめる
        </button>
      </div>
      {#if confirmed !== undefined}
        {@const info = confirmed.info}
        <ConnectPreview {info} legacy={!shared} />
        {#if shared}
          <!-- 読み取り・貼り付けだけでは接続しない。カードを選んでから「つなぐ」（5.5、オーナーの決定 3）。 -->
          {#key confirmed.id}
            <TemplateChoice requested={info.requestedRaw} bind:template />
          {/key}
          <div class="actions stack">
            <button type="button" class="two" disabled={busy} onclick={() => connect({ template })}>
              <span>つなぐ（{chosen?.label}）</span>
              <small>{chosen?.grants}</small>
            </button>
            <button
              type="button"
              class="secondary"
              disabled={busy}
              onclick={() => {
                confirmed = undefined;
              }}
            >
              やめる
            </button>
          </div>
        {:else}
          <!-- 確認の対象が変わったら権限の編集状態を捨てて既定に戻す。 -->
          {#key confirmed.id}
            <PermissionEditor
              initial={MINIMAL_PERMISSIONS}
              submitLabel="承認してつなぐ"
              {busy}
              onsubmit={(permissions) => connect({ permissions })}
            />
          {/key}
        {/if}
      {/if}
    </section>
  {/if}
</main>

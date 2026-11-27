<script lang="ts">
  import { app } from "../../lib/ui/app.svelte.ts";
  import CopyBox from "../../lib/ui/components/CopyBox.svelte";
  import PermissionEditor from "../../lib/ui/components/PermissionEditor.svelte";
  import { describeError } from "../../lib/ui/messages.ts";
  import {
    describePermissions,
    MINIMAL_PERMISSIONS,
    readNostrConnect,
    type NostrConnectInfo,
  } from "../../lib/ui/permissions.ts";
  import { pageSigner } from "../../lib/ui/signer.ts";
  import type { Permissions } from "../../lib/policy/index.ts";

  let bunker = $state("");
  let error = $state("");
  let notice = $state("");
  let busy = $state(false);
  let pasted = $state("");
  // 確認した URI と、その表示内容を一緒に持つ。入力を変えたら破棄する。
  let confirmed = $state<{ uri: string; info: NostrConnectInfo } | undefined>();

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
    error = "";
    notice = "";
    const uri = pasted.trim();
    const info = readNostrConnect(uri);
    confirmed = info === null ? undefined : { uri, info };
    if (info === null) {
      error =
        "nostrconnect:// の形式ではありません。クライアントが出したコードをそのまま貼ってください。";
    }
  }

  async function connect(permissions: Permissions): Promise<void> {
    const account = app.account;
    const target = confirmed;
    if (account === undefined || target === undefined || busy) return;
    busy = true;
    error = "";
    try {
      const result = await pageSigner(account).connectOutbound(target.uri, permissions);
      if (result.kind === "completed") {
        notice = "つながりました。クライアントの画面で確かめてください。";
        pasted = "";
        confirmed = undefined;
      } else {
        error =
          "つなげませんでした。クライアントの Relay に届かなかった可能性があります。もう一度試してください。";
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
        placeholder="nostrconnect://…"></textarea>
      <div class="actions">
        <button
          type="button"
          class="secondary"
          onclick={inspect}
          disabled={busy || pasted.trim() === ""}
        >
          内容を確かめる
        </button>
      </div>
      {#if confirmed !== undefined}
        {@const info = confirmed.info}
        <div class="notice">
          <p>
            クライアント: <strong>{info.name ?? "（名前なし）"}</strong>
            {#if info.url !== null}<span class="muted">（{info.url}）</span>{/if}
          </p>
          <p class="muted mono">{info.client}</p>
          <p class="muted">Relay: {info.relays.join("、")}</p>
          <p>求めている内容（自己申告）: <strong>{describePermissions(info.requested)}</strong></p>
          <p>許す権限を選んで承認してください。初めは公開鍵を教えることだけです。</p>
        </div>
        <PermissionEditor
          initial={MINIMAL_PERMISSIONS}
          submitLabel="承認してつなぐ"
          {busy}
          onsubmit={connect}
        />
      {/if}
    </section>
  {/if}
</main>

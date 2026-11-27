<script lang="ts">
  import { app } from "../../lib/ui/app.svelte.ts";
  import CopyBox from "../../lib/ui/components/CopyBox.svelte";
  import ConnectPreview from "../../lib/ui/components/ConnectPreview.svelte";
  import PermissionEditor from "../../lib/ui/components/PermissionEditor.svelte";
  import QrScanner from "../../lib/ui/components/QrScanner.svelte";
  import { describeError } from "../../lib/ui/messages.ts";
  import {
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
  let scanning = $state(false);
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
    confirmed = { uri: text, info };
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
          disabled={busy || pasted.trim() === ""}
        >
          内容を確かめる
        </button>
      </div>
      {#if confirmed !== undefined}
        {@const info = confirmed.info}
        <ConnectPreview {info} />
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

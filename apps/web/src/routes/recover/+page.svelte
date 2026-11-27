<script lang="ts">
  import { onMount } from "svelte";
  import { replaceState } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { RecoveryBrowser } from "../../lib/account/recovery.ts";
  import { RecoveryChannel, recoveryNonce } from "../../lib/account/recovery-channel.ts";
  import {
    kitOrigin,
    loadKitWasm,
    recoveryError,
    webOrigin,
  } from "../../lib/account/recovery-runtime.ts";
  import { Connection } from "../../lib/storage/index.ts";

  let status = $state("復旧の準備をしています。");
  let error = $state("");
  let done = $state(false);
  let channel: RecoveryChannel | undefined;
  let disposed = false;

  async function run() {
    const db = new Connection();
    let recipient: RecoveryBrowser | undefined;
    try {
      if (window.location.origin !== webOrigin) throw new Error();
      const nonce = window.location.hash.slice(1);
      const opener: unknown = window.opener;
      if (opener && recoveryNonce(nonce)) {
        // WindowProxy's identity is checked by the channel on every message.
        channel = new RecoveryChannel(window.opener as Window, kitOrigin, nonce);
        const start = channel.wait("start");
        channel.send("ready", null);
        await start;
        replaceState(resolve("/recover"), {});
      }
      const wasm = await loadKitWasm();
      if (disposed) return;
      recipient = await RecoveryBrowser.open(wasm, db, webOrigin, channel !== undefined);
      if (await recipient.completeIfRevoked()) {
        done = true;
        channel?.send("failure", null);
        return;
      }
      if (!channel) {
        status = "復旧を再開するには、復旧キットのページでファイルをもう一度選んでください。";
        return;
      }
      await recover(recipient, channel);
      await replacement(recipient, channel);
    } catch (cause) {
      // Recovery has already been committed when only the optional replacement fails.
      if (!disposed && !done) error = recoveryError(cause);
      channel?.send("failure", null);
    } finally {
      recipient?.free();
      channel?.close();
      db.close();
    }
  }

  async function recover(recipient: RecoveryBrowser, peer: RecoveryChannel) {
    const offered = peer.wait("offered");
    peer.send("recipient", recipient.recipient());
    status = "キットからの再共有を待っています。";
    await offered;
    status = "新しい端末に A と B の持ち分を保存しています。";
    await recipient.activate(navigator.storage);
    const transfer = peer.wait("transfer");
    peer.send("active", null);
    status = "引き継いだ権限ログと委任を検証しています。";
    const capsule = await transfer;
    try {
      if (!(await recipient.hasTransfer())) await recipient.stage(capsule);
    } finally {
      capsule.state.fill(0);
      for (const piece of capsule.pending) piece.content.fill(0);
    }
    const retired = peer.wait("retired");
    peer.send("stored", null);
    status = "復旧に使ったキットの失効を待っています。";
    await retired;
    status = "新しい世代の権限ログを公開しています。";
    if (!(await recipient.complete())) throw new Error();
    done = true;
  }

  async function replacement(recipient: RecoveryBrowser, peer: RecoveryChannel) {
    const invite = peer.wait("replacement");
    peer.send("recovered", null);
    const publish = await recipient.offerReplacement(await invite);
    const active = peer.wait("replacement-active");
    peer.send("replacement-offered", null);
    await active;
    await publish();
    peer.send("replacement-published", null);
  }

  onMount(() => {
    void run();
    return () => {
      disposed = true;
      channel?.close();
    };
  });
</script>

<svelte:head>
  <title>端末の復旧 | Rime</title>
  <meta name="referrer" content="no-referrer" />
</svelte:head>

<main>
  <h1>端末の復旧</h1>
  {#if error}
    <p role="alert">{error}</p>
    <p>
      <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- dedicated kit origin -->
      <a href={kitOrigin}>復旧キットのページを開く</a>
    </p>
  {:else if done}
    <p role="status">このブラウザを復旧しました。</p>
    <p>復旧キットのページで新しいキットを作成できます。</p>
    <p><a href={resolve("/")}>Rime を開く</a></p>
  {:else}
    <p role="status">{status}</p>
  {/if}
</main>

<style>
  main {
    max-width: 36rem;
    margin: 12vh auto 0;
    padding: 1.5rem;
    font:
      1rem/1.6 system-ui,
      sans-serif;
  }
</style>

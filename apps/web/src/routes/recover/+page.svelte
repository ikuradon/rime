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
  import {
    acceptPopup,
    publishReplacement,
    receiveRecovery,
    type RecoveryStep,
  } from "../../lib/account/recovery-flow.ts";
  import { Connection } from "../../lib/storage/index.ts";

  let status = $state("");
  let error = $state("");
  let done = $state(false);
  let busy = $state(false);
  let needsKit = $state(false);
  let channel: RecoveryChannel | undefined;
  let disposed = false;

  const progress: Record<RecoveryStep, string> = {
    offering: "キットからの再共有を待っています。",
    saving: "新しい端末に A と B の持ち分を保存しています。",
    transferring: "引き継いだ権限ログと委任を検証しています。",
    waiting_to_retire: "復旧に使ったキットの失効を待っています。",
    retiring: "復旧に使ったキットを失効しています。",
    publishing: "新しい世代の権限ログを公開しています。",
  };

  async function run(peer?: RecoveryChannel, replacement = false) {
    if (busy) return;
    busy = true;
    status = "復旧端末を確認しています。";
    error = "";
    needsKit = false;
    const db = new Connection();
    let recipient: RecoveryBrowser | undefined;
    try {
      if (window.location.origin !== webOrigin) throw new Error("web_origin");
      if (peer) await acceptPopup(peer, detach);
      const wasm = await loadKitWasm();
      if (disposed) return;
      recipient = await RecoveryBrowser.open(
        wasm,
        db,
        webOrigin,
        peer !== undefined && !replacement,
      );
      done = await recipient.completeIfRevoked();
      needsKit = !peer && !done;
      if (peer && replacement && done) {
        status = "新しいキットのファイル保存を待っています。";
        await publishReplacement(recipient, peer);
      } else if (peer && !replacement && !done) {
        await receiveRecovery(
          peer,
          recipient,
          (step) => {
            status = progress[step];
          },
          navigator.storage,
        );
        done = true;
      } else {
        peer?.send("failure", null);
      }
    } catch (cause) {
      if (!disposed) error = recoveryError(cause);
      peer?.reportFailure(cause);
    } finally {
      if (peer) window.opener = null;
      recipient?.free();
      peer?.close();
      db.close();
      status = "";
      busy = false;
    }
  }

  function detach() {
    window.opener = null;
    replaceState(resolve("/recover"), {});
  }

  onMount(() => {
    const fragment = window.location.hash.slice(1);
    const replacement = fragment.startsWith("replace-");
    const nonce = replacement ? fragment.slice("replace-".length) : fragment;
    const opener: unknown = window.opener;
    if (opener && recoveryNonce(nonce)) {
      channel = new RecoveryChannel(window.opener as Window, kitOrigin, nonce);
      void run(channel, replacement);
    } else {
      window.opener = null;
    }
    return () => {
      disposed = true;
      channel?.send("failure", null);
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
  {#if busy}
    <p role="status">{status}</p>
  {/if}
  {#if error}
    <p role="alert">{error}</p>
  {/if}
  {#if done}
    <p role="status">このブラウザを復旧しました。</p>
    <p><a href={resolve("/")}>Rime を開く</a></p>
  {:else if !busy}
    {#if needsKit}
      <p role="status">
        使用したキットの失効を確認できませんでした。キットのページでファイルを選び、復旧を再開してください。
      </p>
    {:else}
      <p>使用したキットがすでに失効している場合は、このブラウザで復旧を再開できます。</p>
    {/if}
    <button type="button" onclick={() => run()}>復旧を再開</button>
    <p>
      <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- dedicated kit origin -->
      <a href={kitOrigin}>復旧キットのページを開く</a>
    </p>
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

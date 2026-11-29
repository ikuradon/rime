<script lang="ts">
  import { onMount } from "svelte";
  import { beforeNavigate, replaceState } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { RecoveryBrowser } from "../../lib/account/recovery.ts";
  import { RecoveryChannel, recoveryNonce } from "../../lib/account/recovery-channel.ts";
  import { withRecoveryLock } from "../../lib/account/recovery-lock.ts";
  import {
    kitOrigin,
    loadKitWasm,
    recoveryError,
    storageBlockedMessage,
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
  let framed = $state(false);
  let channel: RecoveryChannel | undefined;
  let disposed = false;
  const pageLifetime = new AbortController();
  beforeNavigate(({ from, to }) => {
    if (from?.route.id !== to?.route.id) pageLifetime.abort();
  });

  const progress: Record<RecoveryStep, string> = {
    offering: "キットからの再共有を待っています。",
    saving: "新しい端末に A と B の持ち分を保存しています。",
    transferring: "引き継いだ権限ログと委任を検証しています。",
    waiting_to_retire: "復旧に使ったキットの失効を待っています。",
    retiring: "復旧に使ったキットを失効しています。",
    publishing: "新しい世代の権限ログを公開しています。",
  };

  async function run(peer?: RecoveryChannel, replacement = false) {
    if (busy || window.top !== window) return;
    busy = true;
    status = "復旧端末を確認しています。";
    error = "";
    needsKit = false;
    try {
      if (window.location.origin !== webOrigin) throw new Error("web_origin");
      if (peer) await acceptPopup(peer, detach);
      await withRecoveryLock(navigator.locks, () => recover(peer, replacement));
    } catch (cause) {
      if (!disposed) error = recoveryError(cause);
      peer?.reportFailure(cause);
    } finally {
      if (peer) window.opener = null;
      peer?.close();
      status = "";
      busy = false;
    }
  }

  async function recover(peer: RecoveryChannel | undefined, replacement: boolean) {
    if (disposed || peer?.signal.aborted) return;
    const db = new Connection({
      onBlocked: () => {
        status = storageBlockedMessage;
      },
    });
    let recipient: RecoveryBrowser | undefined;
    try {
      const wasm = await loadKitWasm();
      if (disposed || peer?.signal.aborted) return;
      recipient = await RecoveryBrowser.open(
        wasm,
        db,
        webOrigin,
        peer !== undefined && !replacement,
        undefined,
        peer === undefined
          ? pageLifetime.signal
          : AbortSignal.any([pageLifetime.signal, peer.signal]),
      );
      status = "復旧端末を確認しています。";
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
    } finally {
      recipient?.free();
      db.close();
    }
  }

  function detach() {
    window.opener = null;
    replaceState(resolve("/recover"), {});
  }

  onMount(() => {
    if (window.top !== window) {
      framed = true;
      return;
    }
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
      pageLifetime.abort();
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
    <p class="notice" role="status">{status}</p>
  {/if}
  {#if error}
    <p class="error" role="alert">{error}</p>
  {/if}
  {#if framed}
    <p class="error" role="alert">
      復旧ページは埋め込み表示では利用できません。新しいタブで開いてください。
    </p>
    <p>
      <a href={resolve("/recover")} target="_blank" rel="noopener noreferrer">復旧ページを開く</a>
    </p>
  {:else if done}
    <p class="success" role="status">このブラウザを復旧しました。</p>
    <p><a class="button" href={resolve("/")}>Rime を開く</a></p>
  {:else if !busy}
    {#if needsKit}
      <p class="warning" role="status">
        使用したキットの失効を確認できませんでした。キットのページでファイルを選び、復旧を再開してください。
      </p>
    {:else}
      <p>使用したキットがすでに失効している場合は、このブラウザで復旧を再開できます。</p>
    {/if}
    <div class="actions">
      <button type="button" onclick={() => run()}>復旧を再開</button>
    </div>
    <p>
      <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- dedicated kit origin -->
      <a class="muted" href={kitOrigin}>復旧キットのページを開く</a>
    </p>
  {/if}
</main>

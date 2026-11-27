<script lang="ts">
  import { onDestroy } from "svelte";
  import { MAX_KIT_BYTES, KitEnrollment } from "../../../web/src/lib/account/kit.ts";
  import { RecipientEnrollment } from "../../../web/src/lib/account/recipient.ts";
  import {
    activateReplacementKit,
    RecoveryKit,
  } from "../../../web/src/lib/account/recovery-kit.ts";
  import { RecoveryChannel } from "../../../web/src/lib/account/recovery-channel.ts";
  import {
    kitOrigin,
    loadKitWasm,
    recoveryError,
    webOrigin,
  } from "../../../web/src/lib/account/recovery-runtime.ts";
  import { ApiClient, opId } from "../../../web/src/lib/api/index.ts";
  import { Connection } from "../../../web/src/lib/storage/index.ts";
  import { sameBytes } from "../../../web/src/lib/storage/bytes.ts";

  let kit: RecoveryKit | undefined;
  let db: Connection | undefined;
  let status = $state("");
  let error = $state("");
  let checked = $state(false);
  let busy = $state(false);
  let done = $state(false);
  let ready = $state(false);
  let replacementReady = $state(false);
  let saveUrl = $state("");
  let channel: RecoveryChannel | undefined;
  let replace: (() => void) | undefined;
  let readBack: ReturnType<typeof Promise.withResolvers<Uint8Array>> | undefined;
  let download: Uint8Array | undefined;
  let confirmedFile: Uint8Array | undefined;
  let disposed = false;

  async function readFile(file: File): Promise<Uint8Array> {
    if (file.size === 0 || file.size > MAX_KIT_BYTES) throw new Error("invalid_kit_size");
    return new Uint8Array(await file.arrayBuffer());
  }

  async function checkFile(event: Event & { currentTarget: HTMLInputElement }) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = "";
    if (!file || busy) return;
    kit?.free();
    kit = undefined;
    checked = false;
    error = "";
    status = "端末一覧と権限ログを照合しています。";
    busy = true;
    try {
      if (window.location.origin !== kitOrigin || window.top !== window)
        throw new Error("kit_origin");
      if (file.size === 0 || file.size > MAX_KIT_BYTES) {
        error = "64 KB 以下の復旧キットファイルを選んでください。";
        status = "";
        return;
      }
      db ??= new Connection({ name: "rime-kit" });
      const bytes = await readFile(file);
      try {
        const opened = await RecoveryKit.open(await loadKitWasm(), db, webOrigin, bytes);
        if (disposed) opened.free();
        else {
          kit = opened;
          checked = true;
          status = "キットを確認しました。";
        }
      } finally {
        bytes.fill(0);
      }
    } catch (cause) {
      error = recoveryError(cause);
      status = "";
    } finally {
      busy = false;
    }
  }

  function start() {
    if (!kit || !db || busy) return;
    const nonce = opId();
    const peer = window.open(new URL(`/recover#${nonce}`, webOrigin), "_blank", "popup");
    if (!peer) {
      error = "ポップアップを許可してから、もう一度復旧を開始してください。";
      return;
    }
    error = "";
    busy = true;
    const opened = kit;
    kit = undefined;
    channel = new RecoveryChannel(peer, webOrigin, nonce);
    void recover(opened, db, channel);
  }

  async function recover(opened: RecoveryKit, storage: Connection, peer: RecoveryChannel) {
    let retireRequested = false;
    let released = false;
    try {
      status = "WebApp の新しい端末からの招待を待っています。";
      await peer.wait("ready");
      const invitation = peer.wait("recipient");
      peer.send("start", null);
      const recipient = await invitation;
      status = "A と B の持ち分を新しい端末に再共有しています。";
      await opened.offer(recipient);
      const active = peer.wait("active");
      peer.send("offered", null);
      await active;
      status = "新しい端末へ権限ログを引き継いでいます。";
      await transferLog(opened, peer);
      retireRequested = true;
      await opened.retire();
      opened.free();
      released = true;
      status = "使用したキットを失効させました。";
      const recovered = peer.wait("recovered");
      peer.send("retired", null);
      await recovered;
      done = true;
      status = "WebApp の新しい端末を復旧しました。";
      const choice = Promise.withResolvers<void>();
      replace = () => {
        choice.resolve();
      };
      await choice.promise;
      if (!disposed) await makeReplacement(storage, peer);
    } catch (cause) {
      if (!disposed) {
        error =
          retireRequested && !done
            ? "WebApp の復旧ページを再読み込みして、復旧を再開してください。"
            : recoveryError(cause);
      }
      peer.send("failure", null);
    } finally {
      checked = false;
      if (!released) opened.free();
      peer.close();
      busy = false;
    }
  }

  async function transferLog(opened: RecoveryKit, peer: RecoveryChannel) {
    const capsule = await opened.handoff();
    const stored = peer.wait("stored");
    peer.send("transfer", capsule);
    capsule.state.fill(0);
    for (const piece of capsule.pending) piece.content.fill(0);
    await stored;
  }

  async function makeReplacement(storage: Connection, peer: RecoveryChannel) {
    const wasm = await loadKitWasm();
    const key = wasm.DeviceKey.generate();
    const api = new ApiClient(webOrigin, key);
    const recipient = new RecipientEnrollment(wasm, storage, api, key, "recovery_kit");
    const enrollment = new KitEnrollment(recipient);
    try {
      status = "新しい復旧キットを準備しています。";
      const offered = peer.wait("replacement-offered");
      peer.send("replacement", recipient.invite());
      await offered;
      await activateReplacementKit(wasm, storage, webOrigin, enrollment, saveAndRead, async () => {
        status = "新しいキットの権限ログを確認しています。";
        const published = peer.wait("replacement-published");
        peer.send("replacement-active", null);
        await published;
      });
      ready = true;
      status = "新しいキットを確認しました。ファイルは安全な場所に保管してください。";
    } finally {
      confirmedFile?.fill(0);
      confirmedFile = undefined;
      enrollment.free();
      recipient.free();
      key.free();
    }
  }

  async function saveAndRead(file: Uint8Array): Promise<Uint8Array> {
    const bytes = new Uint8Array(file);
    file.fill(0);
    saveUrl = URL.createObjectURL(new Blob([bytes], { type: "application/json" }));
    download = bytes;
    status = "新しいキットを保存し、保存したファイルを選んで確認してください。";
    const pending = Promise.withResolvers<Uint8Array>();
    readBack = pending;
    try {
      return await pending.promise;
    } finally {
      URL.revokeObjectURL(saveUrl);
      saveUrl = "";
      readBack = undefined;
      download = undefined;
      bytes.fill(0);
    }
  }

  async function verifyDownload(event: Event & { currentTarget: HTMLInputElement }) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = "";
    if (!file || !readBack || !download) return;
    const pending = readBack;
    try {
      const bytes = await readFile(file);
      if (download && readBack === pending && sameBytes(download, bytes)) {
        error = "";
        confirmedFile = bytes;
        pending.resolve(bytes);
        return;
      }
      bytes.fill(0);
      error = "保存したファイルが一致しません。ダウンロードしたファイルを選んでください。";
    } catch {
      error = "ダウンロードした復旧キットファイルを選んでください。";
    }
  }

  function createReplacement() {
    const create = replace;
    replace = undefined;
    replacementReady = true;
    create?.();
  }

  onDestroy(() => {
    disposed = true;
    kit?.free();
    channel?.close();
    replace?.();
    readBack?.reject(new Error("closed"));
    db?.close();
  });
</script>

<svelte:head>
  <title>復旧キット | Rime</title>
</svelte:head>

<main>
  <p class="brand">Rime</p>
  <h1>復旧キットで端末を復旧</h1>
  {#if !done}
    <p>
      保存しておいた復旧キットを選んでください。新しいウィンドウで、このブラウザを Rime
      の端末として登録します。
    </p>
    <label for="kit">復旧キットのファイル</label>
    <input
      id="kit"
      type="file"
      accept=".json,.rime,application/json"
      disabled={busy}
      onchange={checkFile}
    />
    <button type="button" disabled={!checked || busy} onclick={start}>復旧を開始</button>
  {:else if !ready && !replacementReady}
    <button type="button" onclick={createReplacement}>新しいキットを作成</button>
  {/if}
  {#if saveUrl}
    <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- local download blob -->
    <a class="download" href={saveUrl} download="rime-recovery-kit.json">新しいキットを保存</a>
    <label for="saved">保存したファイル</label>
    <input id="saved" type="file" accept=".json,.rime,application/json" onchange={verifyDownload} />
  {/if}
  {#if status}
    <p role="status" class="status">{status}</p>
  {/if}
  {#if error}
    <p role="alert" class="error">{error}</p>
  {/if}
  {#if done}
    <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- WebApp origin -->
    <a href={webOrigin}>Rime を開く</a>
  {/if}
</main>

<style>
  :global(body) {
    margin: 0;
    color: #0b1530;
    background: #edf4f7;
    font:
      1rem/1.65 system-ui,
      sans-serif;
  }

  main {
    max-width: 33rem;
    margin: min(10vh, 6rem) auto;
    padding: clamp(1.25rem, 5vw, 2.75rem);
    background: white;
    border: 1px solid #cad9e3;
    border-radius: 1rem;
  }

  .brand {
    color: #325e76;
    font-weight: 700;
    margin: 0;
  }

  h1 {
    font:
      700 clamp(1.6rem, 5vw, 2.2rem) / 1.25 system-ui,
      sans-serif;
    margin: 0.5rem 0 1rem;
  }

  label,
  input {
    display: block;
    max-width: 100%;
  }

  label {
    margin-top: 1.25rem;
    font-weight: 650;
  }

  input {
    margin: 0.4rem 0 1.25rem;
    font: inherit;
  }

  button,
  .download {
    display: inline-block;
    padding: 0.55rem 1rem;
    border: 1px solid transparent;
    border-radius: 0.4rem;
    background: #0b415c;
    color: white;
    font: inherit;
  }

  button:disabled {
    color: #415665;
    background: #e5edf2;
  }

  a {
    color: #0b415c;
  }

  .status,
  .error {
    padding: 0.65rem 0.9rem;
    border-radius: 0.4rem;
    background: #edf4f7;
  }

  .error {
    background: #fff1ed;
    color: #8c2721;
  }

  @media (max-width: 38rem) {
    main {
      margin: 1rem;
    }
  }
</style>

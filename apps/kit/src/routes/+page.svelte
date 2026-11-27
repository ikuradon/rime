<script lang="ts">
  import { onDestroy } from "svelte";
  import {
    MAX_KIT_BYTES,
    KitEnrollment,
    RecipientEnrollment,
    type DeviceKey,
  } from "../../../web/src/lib/account/index.ts";
  import {
    activateReplacementKit,
    BrowserSlotsFull,
    RecoveryKit,
  } from "../../../web/src/lib/account/recovery-kit.ts";
  import { RecoveryChannel } from "../../../web/src/lib/account/recovery-channel.ts";
  import {
    kitOrigin,
    loadKitWasm,
    recoveryError,
    webOrigin,
  } from "../../../web/src/lib/account/recovery-runtime.ts";
  import {
    sendRecovery,
    sendReplacement,
    type RecoveryStep,
  } from "../../../web/src/lib/account/recovery-flow.ts";
  import { ApiClient, ApiFailure, opId } from "../../../web/src/lib/api/index.ts";
  import { Connection } from "../../../web/src/lib/storage/index.ts";
  import { sameBytes } from "../../../web/src/lib/storage/bytes.ts";
  import LostBrowser from "./LostBrowser.svelte";

  let kit = $state.raw<RecoveryKit>();
  let capacity = $state.raw<BrowserSlotsFull>();
  let db: Connection | undefined;
  let status = $state("");
  let error = $state("");
  let busy = $state(false);
  let done = $state(false);
  let ready = $state(false);
  let saveUrl = $state("");
  let channel: RecoveryChannel | undefined;
  let readBack: ReturnType<typeof Promise.withResolvers<Uint8Array>> | undefined;
  let download: Uint8Array | undefined;
  let confirmedFile: Uint8Array | undefined;
  let disposed = false;

  interface Replacement {
    key: DeviceKey;
    recipient: RecipientEnrollment;
    enrollment: KitEnrollment;
    offered: boolean;
  }
  let replacement: Replacement | undefined;

  const progress: Record<RecoveryStep, string> = {
    offering: "A と B の持ち分を新しい端末に再共有しています。",
    saving: "新しい端末に持ち分を保存しています。",
    transferring: "新しい端末へ権限ログを引き継いでいます。",
    waiting_to_retire: "端末の確認を待っています。",
    retiring: "使用したキットの失効前に権限ログを確認しています。",
    publishing: "新しい端末が権限ログを公開しています。",
  };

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

  function openPopup(mode: "recover" | "replace"): RecoveryChannel | undefined {
    if (busy || window.location.origin !== kitOrigin || window.top !== window) return;
    const nonce = opId();
    const fragment = mode === "replace" ? `replace-${nonce}` : nonce;
    const peer = window.open(new URL(`/recover#${fragment}`, webOrigin), "_blank", "popup");
    if (!peer) {
      error = "ポップアップを許可してから、もう一度お試しください。";
      return;
    }
    error = "";
    busy = true;
    channel = new RecoveryChannel(peer, webOrigin, nonce);
    return channel;
  }

  function start() {
    if (!kit || capacity) return;
    const peer = openPopup("recover");
    if (!peer) return;
    const opened = kit;
    kit = undefined;
    void recover(opened, peer);
  }

  async function recover(opened: RecoveryKit, peer: RecoveryChannel) {
    let retiring = false;
    try {
      status = "WebApp の新しい端末からの招待を待っています。";
      await sendRecovery(peer, opened, (step) => {
        retiring ||= step === "retiring";
        status = progress[step];
      });
      done = true;
      status = "WebApp の新しい端末を復旧しました。";
    } catch (cause) {
      if (!disposed) {
        status = "";
        if (cause instanceof BrowserSlotsFull) {
          kit = opened;
          capacity = cause;
        } else error = recoveryError(cause, retiring);
      }
      peer.reportFailure(cause);
    } finally {
      if (opened !== kit) opened.free();
      peer.close();
      busy = false;
    }
  }

  function startReplacement() {
    const peer = openPopup("replace");
    if (!peer) return;
    db ??= new Connection({ name: "rime-kit" });
    void makeReplacement(db, peer);
  }

  async function makeReplacement(storage: Connection, peer: RecoveryChannel) {
    try {
      status = "復旧済みの WebApp 端末を確認しています。";
      await sendReplacement(
        peer,
        async () => {
          const wasm = await loadKitWasm();
          replacement ??= newReplacement(wasm, storage);
          return {
            invite: replacement.offered ? null : replacement.recipient.invite(),
            deviceKey: replacement.key.publicKey,
          };
        },
        (publish) => activateSavedReplacement(storage, peer, publish),
      );
      ready = true;
      done = true;
      status = "新しいキットを確認しました。ファイルは安全な場所に保管してください。";
    } catch (cause) {
      if (!disposed) {
        status = "";
        error = `${recoveryError(cause)} 検証が完了するまで保存したファイルを使わず、作成を再試行してください。`;
      }
      peer.send("failure", null);
      if (
        !replacement?.offered ||
        (cause instanceof ApiFailure && cause.code === "enrollment_closed")
      )
        clearReplacement();
    } finally {
      confirmedFile?.fill(0);
      confirmedFile = undefined;
      if (ready || disposed) clearReplacement();
      peer.close();
      busy = false;
    }
  }

  async function activateSavedReplacement(
    storage: Connection,
    peer: RecoveryChannel,
    publish: () => Promise<void>,
  ): Promise<void> {
    const attempt = replacement;
    if (!attempt) throw new Error("recovery_channel");
    attempt.offered = true;
    await activateReplacementKit(
      await loadKitWasm(),
      storage,
      webOrigin,
      attempt.enrollment,
      (file) => saveAndRead(file, peer.signal),
      async () => {
        status = "新しいキットの権限ログを確認しています。";
        await publish();
      },
    );
  }

  function newReplacement(
    wasm: Awaited<ReturnType<typeof loadKitWasm>>,
    storage: Connection,
  ): Replacement {
    const key = wasm.DeviceKey.generate();
    const recipient = new RecipientEnrollment(
      wasm,
      storage,
      new ApiClient(webOrigin, key),
      key,
      "recovery_kit",
    );
    return { key, recipient, enrollment: new KitEnrollment(recipient), offered: false };
  }

  function clearReplacement() {
    replacement?.enrollment.free();
    replacement?.recipient.free();
    replacement?.key.free();
    replacement = undefined;
  }

  async function saveAndRead(file: Uint8Array, signal: AbortSignal): Promise<Uint8Array> {
    if (signal.aborted) {
      file.fill(0);
      throw new Error("recovery_channel");
    }
    const bytes = new Uint8Array(file);
    file.fill(0);
    saveUrl = URL.createObjectURL(new Blob([bytes], { type: "application/json" }));
    download = bytes;
    status = "新しいキットを保存し、保存したファイルを選んで確認してください。";
    const pending = Promise.withResolvers<Uint8Array>();
    readBack = pending;
    const abort = () => {
      pending.reject(new Error("recovery_channel"));
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await pending.promise;
    } finally {
      signal.removeEventListener("abort", abort);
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

  onDestroy(() => {
    disposed = true;
    kit?.free();
    channel?.close();
    if (!busy) clearReplacement();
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
      disabled={busy || capacity !== undefined}
      onchange={checkFile}
    />
    <button type="button" disabled={!kit || busy || capacity !== undefined} onclick={start}>
      復旧を開始
    </button>
    {#if capacity && kit}
      <LostBrowser
        {kit}
        browsers={capacity.browsers}
        onready={() => {
          capacity = undefined;
          status = "続けるには「復旧を開始」を選んでください。";
        }}
      />
    {/if}
  {/if}
  {#if !ready}
    <p>
      <button type="button" disabled={busy || capacity !== undefined} onclick={startReplacement}>
        復旧済みのブラウザで新しいキットを作成
      </button>
    </p>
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

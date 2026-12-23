<script lang="ts">
  // oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function -- The F9 diagnosis joins the file check. The page coordinates file verification and the recovery popup.
  import { onDestroy, tick } from "svelte";
  import {
    activateReplacementKit,
    BrowserSlotsFull,
    RecoveryKit,
  } from "../../../web/src/lib/account/recovery-kit.ts";
  import { RecoveryChannel } from "../../../web/src/lib/account/recovery-channel.ts";
  import { RecoveryPeerFailed } from "../../../web/src/lib/account/recovery-peer-failed.ts";
  import {
    apiOrigin,
    kitOrigin,
    loadKitWasm,
    recoveryError,
    replacementRegisteredMessage,
    replacementUnconfirmedMessage,
    storageBlockedMessage,
    webOrigin,
  } from "../../../web/src/lib/account/recovery-runtime.ts";
  import {
    sendRecovery,
    sendReplacement,
    type RecoveryStep,
  } from "../../../web/src/lib/account/recovery-flow.ts";
  import { ApiFailure, opId } from "../../../web/src/lib/api/index.ts";
  import { Connection } from "../../../web/src/lib/storage/index.ts";
  import { parseLogBasis } from "../../../web/src/lib/sync/log-basis.ts";
  import CreateKit, { freeAttempt, newAttempt, type KitAttempt } from "./CreateKit.svelte";
  import SaveKit, { readFile, MAX_KIT_BYTES } from "./SaveKit.svelte";
  import LostBrowser from "./LostBrowser.svelte";
  import Repair from "./Repair.svelte";
  import RepairPending from "./RepairPending.svelte";
  import { RepairKit, repairTargetCount } from "../../../web/src/lib/account/repair-kit.ts";
  import { RepairUnavailable } from "../../../web/src/lib/sync/repair-diagnosis.ts";
  import {
    REPAIR_KIT_TARGET,
    REPAIR_READABLE,
    REPAIR_SERIES,
    REPAIR_STOPPED,
    REPAIR_UNUSABLE,
  } from "../../../web/src/lib/ui/repair-text.ts";

  let kit = $state.raw<RecoveryKit>();
  let repair = $state.raw<RepairKit>();
  let repairNotice = $state<string[]>([]);
  /** 一覧の件数だけを照合でき、ログの読取りが 503（L129 の行）。 */
  let pending = $state.raw<{ count: number }>();
  /**
   * 上の状態を、このページが初めて観測した時刻（端末の時計）。照合し直しても同じ状態（503 と件数）が続く間だけ保ち、
   * 別の結果になったら捨てる（前の未確認の時刻を、通常の回や別の回へ持ち越さない）。
   */
  let unconfirmedSince = $state<number>();
  /** 直前の照合までに観測していた上の時刻（照合し直しの間だけ）。 */
  let previousSince: number | undefined;
  /** 上の状態で、中止の導線と再確認のために保つキットのファイル（ページを閉じると消える）。 */
  let pendingFile: Uint8Array | undefined;
  let logBasis = $state("");
  let capacity = $state.raw<BrowserSlotsFull>();
  let db: Connection | undefined;
  let status = $state("");
  let error = $state("");
  let busy = $state(false);
  let done = $state(false);
  /** 選んだファイルの名前。欄の表示（ブラウザごとに違う）に頼らず、受け取ったことを欄のすぐ下に出す。 */
  let filename = $state("");
  /** 今の結果の文が、ファイルの照合のもの（欄のすぐ下に出す）。 */
  let fileResult = $state(false);
  let results = $state<HTMLElement>();
  let ready = $state(false);
  let channel: RecoveryChannel | undefined;
  let disposed = false;

  let replacement: (KitAttempt & { offered: boolean; activated: boolean }) | undefined;
  let creating = $state(false);
  let saveKit: SaveKit | undefined;

  function onStorageBlocked() {
    status = storageBlockedMessage;
  }

  const progress: Record<RecoveryStep, string> = {
    offering: "A と B の持ち分を新しい端末に再共有しています。",
    saving: "新しい端末に持ち分を保存しています。",
    transferring: "新しい端末へ権限ログを引き継いでいます。",
    waiting_to_retire: "端末の確認を待っています。",
    retiring: "使用したキットの失効前に権限ログを確認しています。",
    publishing: "新しい端末が権限ログを公開しています。",
  };

  function forgetPending() {
    pending = undefined;
    pendingFile?.fill(0);
    pendingFile = undefined;
  }

  async function checkFile(event: Event & { currentTarget: HTMLInputElement }) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file || busy) return;
    filename = file.name;
    // 別のファイルを選んだら、前のファイルで観測した時刻は使わない。
    forgetPending();
    unconfirmedSince = undefined;
    await checkKit(() =>
      file.size === 0 || file.size > MAX_KIT_BYTES ? Promise.resolve(null) : readFile(file),
    );
  }

  /** L129 の再確認。同じファイルで照合し直す（初めて観測した時刻は保つ）。 */
  function recheck() {
    const file = pendingFile;
    if (file === undefined || busy) return;
    pendingFile = undefined;
    pending = undefined;
    void checkKit(() => Promise.resolve(file));
  }

  /** `read` が null なら、ファイルの大きさが範囲の外。 */
  async function checkKit(read: () => Promise<Uint8Array | null>) {
    previousSince = unconfirmedSince;
    unconfirmedSince = undefined;
    kit?.free();
    kit = undefined;
    repair?.free();
    repair = undefined;
    repairNotice = [];
    error = "";
    status = "端末一覧と権限ログを照合しています。";
    fileResult = true;
    busy = true;
    try {
      if (window.location.origin !== kitOrigin || window.top !== window)
        throw new Error("kit_origin");
      const bytes = await read();
      if (bytes === null) {
        error = "64 KB 以下の復旧キットファイルを選んでください。";
        status = "";
        return;
      }
      db ??= new Connection({ name: "rime-kit", onBlocked: onStorageBlocked });
      try {
        const basis = parseLogBasis(logBasis);
        let opened: RecoveryKit;
        try {
          opened = await RecoveryKit.open(
            await loadKitWasm(),
            db,
            apiOrigin,
            bytes,
            undefined,
            basis,
          );
        } catch (cause) {
          if (await diagnoseRepair(db, bytes, cause, basis)) return;
          throw cause;
        }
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
      // ブラウザのバーの後ろに隠れない位置に、照合の結果を出す（ファイルの大きさや診断で先に終わったときも）。
      await tick();
      results?.scrollIntoView({ block: "center" });
    }
  }

  /**
   * 通常の復旧で読めなかったときだけ、F9 の診断をする（docs/i6-log-repair.md の手順 1）。通信の途絶・版の不一致は
   * 通常の表示に任せる。扱った場合は true。
   */
  async function diagnoseRepair(
    storage: Connection,
    bytes: Uint8Array,
    cause: unknown,
    basis: ReturnType<typeof parseLogBasis>,
  ): Promise<boolean> {
    if (cause instanceof ApiFailure && cause.code === "unavailable") {
      // ログの読取りが 503（L138 で公開鎖を読める適格なキットの外、公開 intent の後、L129 の照合待ち・保留）。
      // 一覧で照合できた回と件数だけを示す。
      const count = await repairTargetCount(await loadKitWasm(), apiOrigin, bytes).catch(() => {});
      if (count === undefined) return false;
      unconfirmedSince = previousSince ?? performance.now();
      pendingFile?.fill(0);
      pendingFile = bytes.slice();
      pending = { count };
      status = "";
      return true;
    }
    if (cause instanceof ApiFailure) return false;
    status = "権限ログが止まった位置を確かめています。";
    try {
      // 照合情報があれば、同じアカウントの同じ鎖の位置であることを確かめる（違えば unverifiedLogBasis）。
      const result = await RepairKit.open(
        await loadKitWasm(),
        storage,
        apiOrigin,
        bytes,
        undefined,
        undefined,
        basis,
      );
      if (result.kind === "readable") {
        // 停止した端末の位置（同じ鎖で確かめた）より先まで、このリリースの読み手で読めた（最新規則で X が正当）。
        if (basis === undefined || result.head.seq <= basis.head.seq) return false;
        repairNotice = [REPAIR_READABLE];
        status = "";
        return true;
      }
      if (disposed) result.kit.free();
      else repair = result.kit;
      status = "";
      return true;
    } catch (failure) {
      status = "";
      if (failure instanceof RepairUnavailable) {
        repairNotice =
          failure.reason === "rules"
            ? [REPAIR_SERIES]
            : failure.reason === "kit"
              ? [REPAIR_UNUSABLE, REPAIR_KIT_TARGET]
              : [REPAIR_UNUSABLE];
        return true;
      }
      if (
        failure instanceof ApiFailure &&
        (failure.code === "network" || failure.code === "unavailable")
      ) {
        repairNotice = [REPAIR_STOPPED];
        return true;
      }
      return false;
    }
  }

  function openPopup(mode: "recover" | "replace"): RecoveryChannel | undefined {
    if (busy || window.location.origin !== kitOrigin || window.top !== window) return;
    const nonce = opId();
    const fragment = mode === "replace" ? `replace-${nonce}` : nonce;
    const peer = window.open(new URL(`/recover#${fragment}`, webOrigin), "_blank", "popup");
    if (!peer) {
      fileResult = false;
      error = "ポップアップを許可してから、もう一度お試しください。";
      return;
    }
    fileResult = false;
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
    db ??= new Connection({ name: "rime-kit", onBlocked: onStorageBlocked });
    void makeReplacement(db, peer);
  }

  async function makeReplacement(storage: Connection, peer: RecoveryChannel) {
    try {
      status = "復旧済みの WebApp 端末を確認しています。";
      await sendReplacement(
        peer,
        async () => {
          const wasm = await loadKitWasm();
          replacement ??= {
            ...(await newAttempt(wasm, storage)),
            offered: false,
            activated: false,
          };
          status = "復旧済みの WebApp 端末を確認しています。";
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
      const closed = cause instanceof ApiFailure && cause.code === "enrollment_closed";
      // The same attempt (and so the same saved file) stays only if it was offered and its enrollment is open.
      const retained = replacement?.offered === true && !closed;
      if (!disposed) {
        status = "";
        // After the server activated the new kit, "do not use the file, create again" would be false.
        error = `${recoveryError(cause)} ${replacementAdvice(cause, retained && replacement?.activated === true)}`;
      }
      peer.reportFailure(cause);
      if (!retained) clearReplacement();
    } finally {
      saveKit?.clearReadBack();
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
      apiOrigin,
      attempt.enrollment,
      (file, generation) => {
        status = "";
        if (!saveKit) {
          file.fill(0);
          throw new Error("recovery_channel");
        }
        return saveKit.saveAndRead(file, generation, peer.signal);
      },
      async () => {
        // The server activated the new kit before this runs. A failure from here on does not undo that.
        attempt.activated = true;
        status = "新しいキットの権限ログを確認しています。";
        await publish();
      },
    );
  }

  /** The sentence after the cause: facts only once the server activated the new kit, else the old advice. */
  function replacementAdvice(cause: unknown, activated: boolean): string {
    if (!activated) return "検証が完了するまで保存したファイルを使わず、作成を再試行してください。";
    return cause instanceof RecoveryPeerFailed && cause.interrupted
      ? replacementUnconfirmedMessage
      : replacementRegisteredMessage;
  }

  function clearReplacement() {
    freeAttempt(replacement);
    replacement = undefined;
  }

  /** L129 の中止の導線。保留中なら、適格なキットは公開鎖を読んで診断し、回を照会できる。 */
  async function openPending(): Promise<RepairKit | undefined> {
    const file = pendingFile;
    if (file === undefined) throw new Error("kit_file");
    db ??= new Connection({ name: "rime-kit", onBlocked: onStorageBlocked });
    const bytes = file.slice();
    try {
      const result = await RepairKit.open(
        await loadKitWasm(),
        db,
        apiOrigin,
        bytes,
        undefined,
        undefined,
        parseLogBasis(logBasis),
      );
      return result.kind === "failed" ? result.kit : undefined;
    } finally {
      bytes.fill(0);
    }
  }

  onDestroy(() => {
    disposed = true;
    forgetPending();
    kit?.free();
    repair?.free();
    channel?.close();
    if (!busy) clearReplacement();
    db?.close();
  });
</script>

<svelte:head>
  <title>復旧キット | Rime</title>
</svelte:head>

{#snippet outcome()}
  {#if status}<p role="status" class="status">{status}</p>{/if}
  {#if error}<p role="alert" class="error">{error}</p>{/if}
{/snippet}

<main>
  <p class="brand">Rime</p>
  <h1>{creating ? "復旧キットを作る" : "復旧キットで端末を復旧"}</h1>
  {#if creating}
    <CreateKit
      onreset={() => {
        creating = false;
      }}
    />
  {:else if !done}
    <p>
      保存しておいた復旧キットを選んでください。新しいウィンドウで、このブラウザを Rime
      の端末として登録します。
    </p>
    <details>
      <summary>停止した端末からの照合情報</summary>
      <label for="kit-log-basis">停止した端末の診断に出る照合情報</label>
      <textarea
        id="kit-log-basis"
        bind:value={logBasis}
        disabled={busy || kit !== undefined}
        spellcheck="false"
        rows="2"></textarea>
    </details>
    <label for="kit">復旧キットのファイル</label>
    <input
      id="kit"
      type="file"
      accept=".json,.rime,application/json"
      disabled={busy || capacity !== undefined}
      onclick={(event) => {
        // 同じファイルを選び直しても `change` が起きるように、選ぶ直前に空にする。
        event.currentTarget.value = "";
      }}
      onchange={checkFile}
    />
    {#if filename}
      <div bind:this={results}>
        <p class="file">選んだファイル: {filename}</p>
        {#if fileResult}{@render outcome()}{/if}
      </div>
    {/if}
    <button type="button" disabled={!kit || busy || capacity !== undefined} onclick={start}>
      復旧を開始
    </button>
    {#if repair}
      <Repair kit={repair} />
    {:else if pending && unconfirmedSince !== undefined}
      <RepairPending
        count={pending.count}
        since={unconfirmedSince}
        open={openPending}
        onrecheck={recheck}
        onrestart={(opened) => {
          forgetPending();
          if (disposed) opened.free();
          else repair = opened;
        }}
      />
    {/if}
    {#each repairNotice as notice (notice)}
      <p role="status" class="status">{notice}</p>
    {/each}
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
  {#if !ready && !creating && !repair && !pending}
    <h2>復旧キットを作る</h2>
    <p>
      Rime を使っているブラウザがあれば、最初のキットの作成や、すでにあるキットの更新ができます。
    </p>
    <p>
      <button
        type="button"
        disabled={busy || capacity !== undefined}
        onclick={() => (creating = true)}
      >
        最初のキットを作る・作り直す
      </button>
    </p>
    <p>
      <button type="button" disabled={busy || capacity !== undefined} onclick={startReplacement}>
        復旧済みのブラウザで新しいキットを作成
      </button>
    </p>
  {/if}
  <SaveKit bind:this={saveKit} />
  {#if !creating && (!fileResult || done)}{@render outcome()}{/if}
  {#if done && !creating}
    <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- WebApp origin -->
    <a href={new URL("/recover", webOrigin).href}>Rime で復旧の続きを開く</a>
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

  button {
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

  .file {
    margin: 0 0 0.75rem;
    overflow-wrap: anywhere;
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

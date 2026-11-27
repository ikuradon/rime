<script lang="ts" module>
  import {
    KitEnrollment,
    RecipientEnrollment,
    type DeviceKey,
  } from "../../../web/src/lib/account/index.ts";
  import { ApiClient, ApiFailure } from "../../../web/src/lib/api/index.ts";
  import { Connection } from "../../../web/src/lib/storage/index.ts";
  import { webOrigin, loadKitWasm } from "../../../web/src/lib/account/recovery-runtime.ts";

  export interface KitAttempt {
    key: DeviceKey;
    recipient: RecipientEnrollment;
    enrollment: KitEnrollment;
  }

  export function newAttempt(
    wasm: Awaited<ReturnType<typeof loadKitWasm>>,
    storage: Connection,
    fetcher?: typeof fetch,
  ): KitAttempt {
    const key = wasm.DeviceKey.generate();
    try {
      const recipient = new RecipientEnrollment(
        wasm,
        storage,
        new ApiClient(webOrigin, key, fetcher),
        key,
        "recovery_kit",
      );
      return { key, recipient, enrollment: new KitEnrollment(recipient) };
    } catch (cause) {
      key.free();
      throw cause;
    }
  }

  export function freeAttempt(attempt: KitAttempt | undefined) {
    attempt?.enrollment.free();
    attempt?.recipient.free();
    attempt?.key.free();
  }
</script>

<script lang="ts">
  import { onMount, onDestroy } from "svelte";
  import { kitOrigin, recoveryError } from "../../../web/src/lib/account/recovery-runtime.ts";
  import { verifySavedKit } from "../../../web/src/lib/account/recovery-kit.ts";
  import { sleep } from "../../../web/src/lib/ui/time.ts";
  import SaveKit from "./SaveKit.svelte";

  let { onreset }: { onreset: () => void } = $props();
  let pairing: KitAttempt | undefined;
  let db: Connection | undefined;
  let saveKit: SaveKit | undefined;
  let disposed = false;
  let invite = $state("");
  let pairingFileSaved = $state(false);
  let busy = $state(true);
  let ready = $state(false);
  let error = $state("");
  let status = $state("招待コードを作っています。");
  const pairingLifetime = new AbortController();
  const kitFetch: typeof fetch = (input, init) =>
    fetch(input, {
      ...init,
      signal: AbortSignal.any([pairingLifetime.signal, AbortSignal.timeout(12_000)]),
    });

  async function startPairing() {
    busy = true;
    error = "";
    try {
      if (window.location.origin !== kitOrigin || window.top !== window)
        throw new Error("kit_origin");
      const wasm = await loadKitWasm();
      if (disposed) return;
      db ??= new Connection({ name: "rime-kit" });
      pairing = newAttempt(wasm, db, kitFetch);
      invite = pairing.recipient.invite();
      status = "";
    } catch (cause) {
      clearPairing();
      status = "";
      error = recoveryError(cause);
    } finally {
      busy = false;
    }
  }

  function clearPairing() {
    freeAttempt(pairing);
    pairing = undefined;
    invite = "";
    pairingFileSaved = false;
  }

  async function copyInvite() {
    try {
      await navigator.clipboard.writeText(invite);
      error = "";
    } catch {
      error = "招待コードを選択してコピーしてください。";
    }
  }

  async function finishPairing() {
    const saver = saveKit;
    if (!pairing || !db || !saver || busy) return;
    busy = true;
    error = "";
    status = "キットの登録を確認しています。";
    try {
      const file = await pairing.enrollment.activate((bytes) => {
        status = "";
        return saver.saveAndRead(bytes, pairingLifetime.signal);
      });
      try {
        pairingFileSaved = true;
        invite = "";
        status = "登録済みのブラウザが公開した権限ログを確認しています。";
        await waitForKitLog(db, file);
      } finally {
        file.fill(0);
      }
      ready = true;
      status = "新しいキットを確認しました。ファイルは安全な場所に保管してください。";
    } catch (cause) {
      if (!disposed) {
        status = "";
        if (pairingFileSaved) {
          error =
            "権限ログを確認できませんでした。登録済みのブラウザの「端末」で公開を確認し、もう一度お試しください。確認が済むまで保存したファイルは使わないでください。";
        } else if (cause instanceof ApiFailure && cause.code === "enrollment_closed") {
          clearPairing();
          error = recoveryError(cause);
        } else if (
          cause instanceof ApiFailure &&
          ["not_found", "unauthorized", "forbidden"].includes(cause.code)
        ) {
          error = "登録済みのブラウザの「端末」でキットを追加したあと、もう一度お試しください。";
        } else {
          error = recoveryError(cause);
        }
      }
    } finally {
      saver.clearReadBack();
      if (ready || disposed) clearPairing();
      if (disposed) db?.close();
      busy = false;
    }
  }

  async function waitForKitLog(storage: Connection, file: Uint8Array) {
    const wasm = await loadKitWasm();
    // D1 checks for activation separately and might still be publishing the epoch.
    /* oxlint-disable eslint/no-await-in-loop */
    for (let attempt = 0; ; attempt += 1) {
      pairingLifetime.signal.throwIfAborted();
      try {
        await verifySavedKit(wasm, storage, webOrigin, file, kitFetch);
        return;
      } catch (cause) {
        if (attempt === 4 || pairingLifetime.signal.aborted) throw cause;
      }
      await sleep(1500);
    }
    /* oxlint-enable eslint/no-await-in-loop */
  }

  onMount(() => {
    void startPairing();
  });

  onDestroy(() => {
    disposed = true;
    pairingLifetime.abort();
    if (busy) return;
    clearPairing();
    db?.close();
  });
</script>

<h2>登録済みのブラウザからキットを作る</h2>
{#if invite && !busy}
  <p>
    登録済みのブラウザで Rime の「端末」ページを開き、「端末を追加する」で種類を
    「復旧キット」にして、下のコードを貼り付けてください。このコードは 10 分で期限が切れます。
    追加後は「ファイルの作成へ進む」を選んでください。
  </p>
  <label for="kit-invite">招待コード</label>
  <textarea id="kit-invite" rows="4" readonly spellcheck="false" value={invite}></textarea>
  <div class="actions">
    <button type="button" onclick={copyInvite}>コードをコピー</button>
    <button type="button" onclick={finishPairing}>ファイルの作成へ進む</button>
  </div>
{:else if pairingFileSaved && !busy}
  <button type="button" onclick={finishPairing}>権限ログをもう一度確認する</button>
{/if}
<SaveKit bind:this={saveKit} />
{#if status}<p role="status" class="status">{status}</p>{/if}
{#if error}<p role="alert" class="error">{error}</p>{/if}
{#if !busy}
  <button type="button" onclick={onreset}>戻る</button>
{/if}

<style>
  button {
    display: inline-block;
    padding: 0.55rem 1rem;
    border: 1px solid transparent;
    border-radius: 0.4rem;
    background: #0b415c;
    color: white;
    font: inherit;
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

  textarea {
    box-sizing: border-box;
    width: 100%;
    margin: 0.4rem 0 0.75rem;
    font: inherit;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-bottom: 1rem;
  }
</style>

<script lang="ts" module>
  import { jobProtocol } from "../../../web/src/lib/api/protocol.ts";
  import {
    KitEnrollment,
    RecipientEnrollment,
    type DeviceKey,
  } from "../../../web/src/lib/account/index.ts";
  import { registrationClient } from "../../../web/src/lib/account/writer-client.ts";
  import { ApiClient, ApiFailure } from "../../../web/src/lib/api/index.ts";
  import { acquireRegistration, Connection } from "../../../web/src/lib/storage/index.ts";
  import { apiOrigin, loadKitWasm } from "../../../web/src/lib/account/recovery-runtime.ts";

  export interface KitAttempt {
    key: DeviceKey;
    recipient: RecipientEnrollment;
    enrollment: KitEnrollment;
  }

  export async function newAttempt(
    wasm: Awaited<ReturnType<typeof loadKitWasm>>,
    storage: Connection,
    fetcher?: typeof fetch,
    signal?: AbortSignal,
  ): Promise<KitAttempt> {
    const lease = await acquireRegistration(storage, {
      kind: "kit-receive",
      origin: apiOrigin,
      expected: null,
      ...(signal === undefined ? {} : { signal }),
    });
    let key: DeviceKey | undefined;
    try {
      key = wasm.DeviceKey.generate();
      const api = registrationClient(
        new ApiClient(apiOrigin, jobProtocol, key, fetcher),
        lease.writer,
      );
      await api.server();
      const recipient = new RecipientEnrollment(wasm, lease.writer, api, key, "recovery_kit");
      recipient.retainLease(lease);
      return { key, recipient, enrollment: new KitEnrollment(recipient) };
    } catch (cause) {
      key?.free();
      await lease.end();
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
  import {
    kitOrigin,
    recoveryError,
    storageBlockedMessage,
  } from "../../../web/src/lib/account/recovery-runtime.ts";
  import { waitForSavedKit } from "./kit-verification.ts";
  import SaveKit from "./SaveKit.svelte";

  let { onreset }: { onreset: () => void } = $props();
  let pairing: KitAttempt | undefined;
  let db: Connection | undefined;
  let saveKit: SaveKit | undefined;
  let disposed = false;
  let invite = $state("");
  let copied = $state(false);
  let pairingFileSaved = $state(false);
  let busy = $state(true);
  let ready = $state(false);
  let error = $state("");
  let status = $state("招待コードを作っています。");
  const pairingLifetime = new AbortController();
  const kitFetch: typeof fetch = (input, init) => {
    const signals = [pairingLifetime.signal, AbortSignal.timeout(12_000)];
    if (init?.signal) signals.push(init.signal);
    return fetch(input, {
      ...init,
      signal: AbortSignal.any(signals),
    });
  };

  async function startPairing() {
    busy = true;
    error = "";
    try {
      if (window.location.origin !== kitOrigin || window.top !== window)
        throw new Error("kit_origin");
      const wasm = await loadKitWasm();
      if (disposed) return;
      db ??= new Connection({
        name: "rime-kit",
        onBlocked: () => {
          status = storageBlockedMessage;
        },
      });
      pairing = await newAttempt(wasm, db, kitFetch, pairingLifetime.signal);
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
    copied = false;
    pairingFileSaved = false;
  }

  async function copyInvite() {
    try {
      await navigator.clipboard.writeText(invite);
      copied = true;
      error = "";
    } catch {
      copied = false;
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
      const file = await pairing.enrollment.activate((bytes, generation) => {
        status = "";
        return saver.saveAndRead(bytes, generation, pairingLifetime.signal);
      });
      await verifyFile(file, db);
      ready = true;
      status = "新しいキットを確認しました。ファイルは安全な場所に保管してください。";
    } catch (cause) {
      if (!disposed) {
        status = "";
        if (pairingFileSaved) {
          error =
            "権限ログを確認できませんでした。Rime の「端末」を開き、「復旧キットが有効になりました」と出るか、一覧でこのキットが「有効」になったら、このページに戻ってもう一度確認してください。確認が済むまで保存したファイルは使わないでください。";
        } else if (cause instanceof ApiFailure && cause.code === "enrollment_closed") {
          clearPairing();
          error =
            "このキットの登録は閉じています（時間切れか、Rime でやめました）。使うのは、Rime の「端末」の一覧で「有効」と出るキットのファイルだけにしてください。有効にならなかったキットのファイルにも秘密が入っているので、一覧で確かめてから削除してください。作り直すときは、「戻る」から新しいコードを作ってください。";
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

  async function verifyFile(file: Uint8Array, storage: Connection) {
    try {
      pairingFileSaved = true;
      invite = "";
      status =
        "ファイルを読み戻しました。Rime の「端末」のページに戻ってください。Rime が前に出ている間に、登録を仕上げます。「復旧キットが有効になりました」と出るか、一覧でこのキットが「有効」になったら、このページに戻って確認の結果を見てください。確認が済むまで保存したファイルは使わないでください。";
      await waitForSavedKit({
        wasm: await loadKitWasm(),
        db: storage,
        origin: apiOrigin,
        file,
        signal: pairingLifetime.signal,
        fetcher: kitFetch,
      });
    } finally {
      file.fill(0);
    }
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
    追加したら、数分以内にこのページへ戻って「ファイルの作成へ進む」を選び、
    ファイルを保存して読み戻してください。読み戻した後は Rime の「端末」のページに戻ると、
    登録を仕上げます。
  </p>
  <p><strong>終わるまで、このページのタブを閉じないでください。</strong></p>
  <p>
    閉じたり読み込み直したりすると、最初からやり直しです。そのときは、ここで新しいコードを作り、
    Rime の「端末を追加する」で追加してください。Rime に「このキットをやめる」が出ていれば、
    先にそれを押してください。
  </p>
  <label for="kit-invite">招待コード</label>
  <textarea id="kit-invite" rows="4" readonly spellcheck="false" value={invite}></textarea>
  <div class="actions">
    <button type="button" onclick={copyInvite}>コードをコピー</button>
    <button type="button" onclick={finishPairing}>ファイルの作成へ進む</button>
  </div>
  {#if copied}<p role="status" class="status">コピーしました。</p>{/if}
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

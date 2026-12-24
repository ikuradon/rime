<script lang="ts" module>
  import { MAX_KIT_BYTES } from "../../../web/src/lib/account/index.ts";

  export { MAX_KIT_BYTES };

  export async function readFile(file: File): Promise<Uint8Array> {
    if (file.size === 0 || file.size > MAX_KIT_BYTES) throw new Error("invalid_kit_size");
    return new Uint8Array(await file.arrayBuffer());
  }
</script>

<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import { sameBytes } from "../../../web/src/lib/storage/bytes.ts";

  let saveUrl = $state("");
  let filename = $state("");
  let error = $state("");
  let link = $state<HTMLElement>();
  let download: Uint8Array | undefined;
  let confirmedFile: Uint8Array | undefined;
  let readBack: ReturnType<typeof Promise.withResolvers<Uint8Array>> | undefined;

  export function clearReadBack(): void {
    confirmedFile?.fill(0);
    confirmedFile = undefined;
  }

  export async function saveAndRead(
    file: Uint8Array,
    generation: number,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    if (signal.aborted) {
      file.fill(0);
      throw new Error("recovery_channel");
    }
    clearReadBack();
    const bytes = new Uint8Array(file);
    file.fill(0);
    filename = `rime-recovery-kit-${generation}.json`;
    saveUrl = URL.createObjectURL(new Blob([bytes], { type: "application/json" }));
    download = bytes;
    error = "";
    const pending = Promise.withResolvers<Uint8Array>();
    readBack = pending;
    const abort = () => {
      pending.reject(new Error("recovery_channel"));
    };
    signal.addEventListener("abort", abort, { once: true });
    // 長いページの下や、別のタブから戻った画面の外に、次に押すものが隠れないようにする。
    void tick().then(() => link?.scrollIntoView({ block: "center" }));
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
    readBack?.reject(new Error("closed"));
    clearReadBack();
  });
</script>

{#if saveUrl}
  <p role="status">新しいキットを保存し、保存したファイルを選んで確認してください。</p>
  <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- local download blob -->
  <a bind:this={link} href={saveUrl} download={filename}>新しいキットを保存</a>
  <p>iPhone では、ふつう「ファイル」アプリの「ダウンロード」に入ります。</p>
  <label for="saved">保存したファイル</label>
  <input id="saved" type="file" accept=".json,.rime,application/json" onchange={verifyDownload} />
  {#if error}<p role="alert" class="error">{error}</p>{/if}
{/if}

<style>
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

  a {
    display: inline-block;
    padding: 0.55rem 1rem;
    border: 1px solid transparent;
    border-radius: 0.4rem;
    background: #0b415c;
    color: white;
    font: inherit;
  }

  .error {
    padding: 0.65rem 0.9rem;
    border-radius: 0.4rem;
    background: #fff1ed;
    color: #8c2721;
  }
</style>

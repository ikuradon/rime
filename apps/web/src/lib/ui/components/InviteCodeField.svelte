<script lang="ts">
  import { scannedInviteCode } from "../invite-code.ts";
  import QrScanner from "./QrScanner.svelte";

  let {
    value = $bindable(""),
    scanning = $bindable(false),
    disabled = false,
  }: {
    value: string;
    /** カメラを開いている間は true。親は、この間は登録を始めない。 */
    scanning?: boolean;
    disabled?: boolean;
  } = $props();

  let error = $state("");
  let notice = $state("");

  function start(): void {
    if (disabled || scanning) return;
    error = "";
    notice = "";
    scanning = true;
  }

  // 検査して欄に入れるだけ。登録は利用者がボタンを押すまで始めない。読んだ文字列は記録も表示もしない。
  function scanned(text: string): void {
    if (!scanning) return;
    scanning = false;
    const code = scannedInviteCode(text);
    if (code === undefined) {
      error =
        "招待コードの QR コードではありません。管理者から受け取った招待コードの QR を読み取るか、コードを入力してください。";
      return;
    }
    value = code;
    notice = "招待コードを読み取りました。内容を確かめて、よければ登録を進めてください。";
  }

  // 欄が消えるとき（登録の開始・離脱）は、読み取り中の印も消す。QrScanner が track と worker を止める。
  $effect(() => () => {
    scanning = false;
  });
</script>

<label for="invite">招待コード</label>
<input
  id="invite"
  type="text"
  bind:value
  required
  autocomplete="off"
  spellcheck="false"
  oninput={() => {
    notice = "";
  }}
/>
<p class="muted">
  このサーバーは招待制です。管理者から受け取ったコードを入れるか、QR を読み取ってください。
</p>
{#if error}
  <p class="error" role="alert">{error}</p>
{/if}
{#if notice}
  <p class="notice" role="status">{notice}</p>
{/if}
{#if scanning}
  <QrScanner
    onText={scanned}
    pasteHint="招待コードを入力してください。"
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
  <button type="button" class="secondary" onclick={start} disabled={disabled || scanning}>
    QR を読み取る
  </button>
</div>

<script lang="ts">
  import { resolve } from "$app/paths";
  import { kitOrigin } from "../../lib/account/recovery-runtime.ts";
  import { app } from "../../lib/ui/app.svelte.ts";

  const pushText = $derived(
    app.push === "granted"
      ? "オン"
      : app.push === "denied"
        ? "ブラウザで拒否されています"
        : app.push === "unsupported"
          ? "このブラウザでは使えません"
          : "まだ許可していません",
  );
</script>

<svelte:head>
  <title>設定 | Rime</title>
</svelte:head>

<main>
  <h1>設定</h1>
  {#if app.phase !== "ready"}
    <p class="notice">登録済みの端末でだけ使えます。</p>
  {:else}
    <h2 class="section">通知</h2>
    <ul class="list">
      <li>
        <span class="tx">
          <b>署名の確認の通知</b>
          <span>いまの状態: {pushText}</span>
        </span>
        {#if app.push === "default" || app.push === undefined}
          <button type="button" class="small" onclick={() => app.turnOnPush()}>
            通知を有効にする
          </button>
        {/if}
      </li>
      <li>
        <span class="tx">
          <b>通知の診断</b>
          <span>通知が届かないときに、原因を確かめます。</span>
        </span>
        <a class="button secondary small" href={resolve("/diagnostics")}>開く</a>
      </li>
    </ul>

    <h2 class="section">鍵と復旧</h2>
    <ul class="list">
      <li>
        <span class="tx">
          <b>端末と復旧キット</b>
          <span>端末の追加・失効と、復旧キットの作成。</span>
        </span>
        <a class="button secondary small" href={resolve("/devices")}>開く</a>
      </li>
      <li>
        <span class="tx">
          <b>復旧キットのページ</b>
          <span>別のオリジンで、ファイルを作る・復旧します。</span>
        </span>
        <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- 別オリジン（復旧キットのページ） -->
        <a class="button secondary small" href={kitOrigin} rel="noopener noreferrer">開く</a>
      </li>
    </ul>
    <p class="muted">通知の細かい設定と、鍵（nsec）の移管の説明は、次の更新で追加します。</p>
  {/if}
</main>

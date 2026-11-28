<script lang="ts">
  import { asset, resolve } from "$app/paths";
  import { app } from "../../../lib/ui/app.svelte.ts";
  import Icon from "../../../lib/ui/components/Icon.svelte";
  import {
    IOS_PREVIEW,
    NOTIFICATION_DEFAULTS,
    noticePreview,
    pushState,
    v1Notices,
  } from "../../../lib/ui/notification-settings.ts";
  import { jobProtocol } from "../../../lib/ui/runtime.ts";

  const push = $derived(pushState(app.push));
  const withDetails = noticePreview(true, false);
  const withoutDetails = noticePreview(false, false);
</script>

<svelte:head>
  <title>通知の設定 | Rime</title>
</svelte:head>

<main>
  <p class="small"><a href={resolve("/settings")}>‹ 設定</a></p>
  <h1>通知</h1>
  {#if app.phase !== "ready"}
    <p class="notice">登録済みの端末でだけ使えます。</p>
  {:else}
    <ul class="list">
      <li>
        <span class="ic"><Icon name="bell" /></span>
        <span class="tx">
          <b>通知の許可</b>
          <span>いまの状態: {push.text}</span>
        </span>
        {#if app.push === "default" || app.push === undefined}
          <button type="button" class="small" onclick={() => app.turnOnPush()}>
            通知を有効にする
          </button>
        {:else}
          <span class={push.chip}>{push.label}</span>
        {/if}
      </li>
      {#if jobProtocol === 2}
        <li class="setting">
          <label for="notify-details">
            <span class="ic"><Icon name="info" /></span>
            <span class="tx">
              <b>通知に詳細を出す</b>
              <span id="notify-details-help">
                アプリ名と、署名・暗号化・復号のどれかを出します。オフにすると「確認が必要な要求があります」だけになります。
              </span>
            </span>
            <input
              id="notify-details"
              class="sw"
              type="checkbox"
              role="switch"
              checked={NOTIFICATION_DEFAULTS.details}
              disabled
              aria-describedby="notify-details-help notify-fixed"
            />
          </label>
        </li>
        <li class="setting">
          <label for="notify-automatic">
            <span class="ic"><Icon name="pulse" /></span>
            <span class="tx">
              <b>自動処理を通知する</b>
              <span id="notify-automatic-help">確認なしで署名したときにも、知らせます。</span>
            </span>
            <input
              id="notify-automatic"
              class="sw"
              type="checkbox"
              role="switch"
              checked={NOTIFICATION_DEFAULTS.automatic}
              disabled
              aria-describedby="notify-automatic-help notify-fixed"
            />
          </label>
        </li>
      {/if}
    </ul>
    {#if jobProtocol === 2}
      <p class="muted small" id="notify-fixed">
        この 2
        つの設定は、いまは変えられません。この端末では、詳細を出す（オン）・自動処理を通知しない（オフ）の既定のまま動いています。
        画面から変える機能は、保存の仕組みの更新のあとに加えます。
      </p>

      <h2 class="section">ロック画面での見え方（例）</h2>
      <div class="lockview">
        <p class="cap">詳細を出す（オン）</p>
        <div class="noti">
          <img src={asset("favicon.svg")} alt="" />
          <div>
            <b>{withDetails.title}</b>
            <span>{withDetails.body}</span>
          </div>
          <time>いま</time>
        </div>
      </div>
      <div class="lockview">
        <p class="cap">詳細を出さない（オフ）</p>
        <div class="noti">
          <img src={asset("favicon.svg")} alt="" />
          <div>
            <b>{withoutDetails.title}</b>
            <span>{withoutDetails.body}</span>
          </div>
          <time>いま</time>
        </div>
      </div>
      <p class="muted small">
        例の名前・鍵で作った見え方です。要求の本文・秘密・メッセージの本文は、通知に出しません。
      </p>
    {:else}
      <p class="notice" role="note" id="notify-v1">
        <span class="note-title">この版では、通知の内容は変えられません</span>
        通知に詳細を出す・自動処理を通知する、の 2 つの設定は、この版ではまだ使われていません。通知には、いつも一般の文言（アプリ名や操作は出しません）を出し、内容は通知から開く確認ページで見せます。
        確認なしで自動に処理する要求でも、処理の前に、次の一般の通知が出ます。
      </p>
      <h2 class="section">ロック画面での見え方（例）</h2>
      {#each v1Notices as notice (notice.label)}
        <div class="lockview">
          <p class="cap">{notice.label}</p>
          <div class="noti">
            <img src={asset("favicon.svg")} alt="" />
            <div>
              <b>{notice.title}</b>
              <span>{notice.body}</span>
            </div>
            <time>いま</time>
          </div>
        </div>
      {/each}
    {/if}

    <p class="notice vio" role="note">
      <span class="note-title">{IOS_PREVIEW.title}</span>
      {IOS_PREVIEW.body}
    </p>

    <ul class="list">
      <li class="linked">
        <a class="rowlink" href={resolve("/diagnostics")}>
          <span class="ic"><Icon name="pulse" /></span>
          <span class="tx">
            <b>通知の診断</b>
            <span>届かないときは、ここで原因を調べます。</span>
          </span>
          <span class="go"><Icon name="chev" /></span>
        </a>
      </li>
    </ul>
  {/if}
</main>

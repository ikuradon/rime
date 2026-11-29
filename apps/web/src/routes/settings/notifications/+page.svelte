<script lang="ts">
  import { asset, resolve } from "$app/paths";
  import {
    notificationSettings,
    saveNotificationSetting,
    type NotificationSettings,
  } from "../../../lib/storage/index.ts";
  import type { Account } from "../../../lib/ui/account-flow.ts";
  import { app } from "../../../lib/ui/app.svelte.ts";
  import Icon from "../../../lib/ui/components/Icon.svelte";
  import { describeError } from "../../../lib/ui/messages.ts";
  import {
    IOS_PREVIEW,
    noticePreview,
    pushState,
    v1Notices,
  } from "../../../lib/ui/notification-settings.ts";
  import { jobProtocol } from "../../../lib/ui/runtime.ts";
  import {
    NOTICE_APPROVAL_FALLBACK,
    NOTICE_SHARED_JOB,
    NOTICE_UPDATE,
  } from "../../../lib/worker/notice.ts";

  const push = $derived(pushState(app.push));
  const withDetails = noticePreview(true, false);
  const withoutDetails = noticePreview(false, false);

  let settings = $state.raw<NotificationSettings>();
  let saving = $state(false);
  let loadFailure = $state("");
  let saveFailure = $state("");
  let stale = $state(false);
  let lifetime: AbortSignal | undefined;

  async function load(account: Account, signal: AbortSignal): Promise<void> {
    loadFailure = "";
    try {
      const stored = await notificationSettings(account.rt.db, signal);
      if (!signal.aborted) settings = stored;
    } catch (cause) {
      if (!signal.aborted) loadFailure = describeError(cause);
    }
  }

  $effect(() => {
    if (jobProtocol !== 2 || app.phase !== "ready" || app.account === undefined) return;
    const controller = new AbortController();
    lifetime = controller.signal;
    settings = undefined;
    saving = false;
    saveFailure = "";
    stale = false;
    void load(app.account, controller.signal);
    return () => {
      controller.abort();
    };
  });

  function retryLoad(): void {
    if (app.account !== undefined && lifetime !== undefined && !lifetime.aborted)
      void load(app.account, lifetime);
  }

  async function change(event: Event, setting: keyof NotificationSettings): Promise<void> {
    const input = event.currentTarget;
    const account = app.account;
    const signal = lifetime;
    if (!(input instanceof HTMLInputElement) || settings === undefined) return;
    const enabled = input.checked;
    input.checked = settings[setting];
    if (account === undefined || signal === undefined || signal.aborted || saving) return;
    saving = true;
    saveFailure = "";
    try {
      const saved = await saveNotificationSetting(
        account.rt.db,
        account.current,
        setting,
        enabled,
        signal,
      );
      if (signal.aborted) return;
      if (saved === undefined) {
        settings = undefined;
        stale = true;
      } else {
        settings = saved;
      }
    } catch (cause) {
      if (!signal.aborted) saveFailure = describeError(cause);
    } finally {
      if (!signal.aborted) saving = false;
    }
  }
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
      {#if jobProtocol === 2 && settings !== undefined}
        <li class="setting">
          <label for="notify-details">
            <span class="ic"><Icon name="info" /></span>
            <span class="tx">
              <b>通知に詳細を出す</b>
              <span id="notify-details-help">
                承認や自動処理の通知に、アプリ名と操作（署名・暗号化・復号）を表示します。
              </span>
            </span>
            <input
              id="notify-details"
              class="sw"
              type="checkbox"
              role="switch"
              checked={settings.details}
              disabled={saving}
              onchange={(event) => change(event, "details")}
              aria-describedby="notify-details-help"
            />
          </label>
        </li>
        <li class="setting">
          <label for="notify-automatic">
            <span class="ic"><Icon name="pulse" /></span>
            <span class="tx">
              <b>自動処理を通知する</b>
              <span id="notify-automatic-help">確認なしで処理したときにも、結果を知らせます。</span>
            </span>
            <input
              id="notify-automatic"
              class="sw"
              type="checkbox"
              role="switch"
              checked={settings.automatic}
              disabled={saving}
              onchange={(event) => change(event, "automatic")}
              aria-describedby="notify-automatic-help"
            />
          </label>
        </li>
      {/if}
    </ul>
    {#if jobProtocol === 2}
      {#if stale}
        <p class="error" role="alert">
          端末の登録状態が変わりました。ページを再読み込みしてください。
        </p>
      {:else if loadFailure !== ""}
        <p class="error" role="alert">通知の設定を読み込めませんでした。{loadFailure}</p>
        <button type="button" class="secondary" onclick={retryLoad}>設定を読み直す</button>
      {:else if settings === undefined}
        <p role="status">通知の設定を読み込んでいます…</p>
      {:else if saveFailure !== ""}
        <p class="error" role="alert">通知の設定を保存できませんでした。{saveFailure}</p>
      {/if}
      <p class="muted small">
        要求を受け取った直後は、設定にかかわらず「{NOTICE_SHARED_JOB}」と表示することがあります。
        承認待ちの詳細をすぐに表示できないときは、「{NOTICE_APPROVAL_FALLBACK}」と知らせます。
        自動処理の通知をオフにしていても、「{NOTICE_UPDATE}」という音の鳴らない一時通知が出ることがあります。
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

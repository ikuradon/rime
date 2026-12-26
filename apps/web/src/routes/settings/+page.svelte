<script lang="ts">
  import { resolve } from "$app/paths";
  import { kitOrigin } from "../../lib/account/recovery-runtime.ts";
  import { app } from "../../lib/ui/app.svelte.ts";
  import Icon from "../../lib/ui/components/Icon.svelte";
  import NotReady from "../../lib/ui/components/NotReady.svelte";
  import Starting from "../../lib/ui/components/Starting.svelte";
  import { pushState } from "../../lib/ui/notification-settings.ts";
  import { isAppleHomeScreenApp } from "../../lib/platform/requirements.ts";

  // iPhone のホーム画面のアプリでは、キットのページが Rime の上に重なる。開き方のあるシートへ送る。
  const kitPage = isAppleHomeScreenApp(globalThis) ? resolve("/devices?sheet=kit") : kitOrigin;
  const push = $derived(pushState(app.push));
  const kitCount = $derived(
    app.list?.devices.filter(
      (device) =>
        device.kind === "recovery_kit" &&
        (device.state === "active" || device.state === "revocation_pending"),
    ).length ?? 0,
  );
</script>

<svelte:head>
  <title>設定 | Rime</title>
</svelte:head>

<main>
  <h1>設定</h1>
  {#if app.phase === "loading"}
    <Starting />
  {:else if app.phase !== "ready"}
    <NotReady />
  {:else}
    <h2 class="section">通知</h2>
    <ul class="list">
      <li class="linked">
        <a class="rowlink" href={resolve("/settings/notifications")}>
          <span class="ic"><Icon name="bell" /></span>
          <span class="tx">
            <b>通知の設定</b>
            <span>いまの状態: {push.text}</span>
          </span>
          <span class={push.chip}>{push.label}</span>
          <span class="go"><Icon name="chev" /></span>
        </a>
      </li>
      <li class="linked">
        <a class="rowlink" href={resolve("/diagnostics")}>
          <span class="ic"><Icon name="pulse" /></span>
          <span class="tx">
            <b>通知の診断</b>
            <span>通知が届かないときに、原因を確かめます。</span>
          </span>
          <span class="go"><Icon name="chev" /></span>
        </a>
      </li>
    </ul>

    <h2 class="section">鍵と復旧</h2>
    <ul class="list">
      <li class="linked">
        <a class="rowlink" href={resolve("/devices")}>
          <span class="ic"><Icon name="phone" /></span>
          <span class="tx">
            <b>端末と復旧キット</b>
            <span>端末の追加・失効と、復旧キットの作成。</span>
          </span>
          {#if kitCount === 0}<span class="chip warn">キットなし</span>{/if}
          <span class="go"><Icon name="chev" /></span>
        </a>
      </li>
      <li class="linked">
        <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- 別オリジン（復旧キットのページ） -->
        <a class="rowlink" href={kitPage} rel="noopener noreferrer">
          <span class="ic"><Icon name="lock" /></span>
          <span class="tx">
            <b>復旧キットのページ</b>
            <span>別のオリジンで、ファイルを作る・復旧します。</span>
          </span>
          <span class="go"><Icon name="chev" /></span>
        </a>
      </li>
      <li class="linked">
        <a class="rowlink" href={resolve("/settings/transfer")}>
          <span class="ic"><Icon name="key" /></span>
          <span class="tx">
            <b>nsec の移管について</b>
            <span>別のアカウントで使っている鍵を、新しいアカウントに移す手続きの説明。</span>
          </span>
          <span class="go"><Icon name="chev" /></span>
        </a>
      </li>
    </ul>
  {/if}
</main>

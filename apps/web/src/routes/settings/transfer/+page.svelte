<script lang="ts">
  import { resolve } from "$app/paths";
  import { app } from "../../../lib/ui/app.svelte.ts";
  import Icon from "../../../lib/ui/components/Icon.svelte";
  import Steps from "../../../lib/ui/components/Steps.svelte";
  import {
    TRANSFER_DANGER,
    TRANSFER_LIMIT,
    TRANSFER_RANGE,
    TRANSFER_STEPS,
  } from "../../../lib/ui/transfer-text.ts";
</script>

<svelte:head>
  <title>nsec の移管について | Rime</title>
</svelte:head>

<main>
  <p class="small"><a href={resolve("/settings")}>‹ 設定</a></p>
  <h1>nsec の移管について</h1>
  {#if app.phase !== "ready"}
    <p class="notice">登録済みの端末でだけ使えます。</p>
  {:else}
    <p class="lead">
      いま使っている nsec が、別のアカウントですでに使われているとき、元の nsec
      を持っている証明を送って、新しいアカウントに移す手続きです。nsec を扱う手続きは、この移管の 1
      本です。
    </p>

    <p class="notice vio" role="note">
      <span class="note-title">{TRANSFER_RANGE.title}</span>
      {TRANSFER_RANGE.body}
    </p>

    <h2 class="section">移管のながれ</h2>
    <section class="card">
      <Steps label="移管のながれ" steps={TRANSFER_STEPS} />
    </section>

    <p class="success" role="note">
      元のアカウントに使える端末がないときは、待たずにすぐ移管します。
    </p>

    <h2 class="section">はじめかた</h2>
    <p class="muted">
      移管は、新しいアカウントの登録画面で nsec
      を取り込むときに、「この鍵は別のアカウントにあります」と表示されたら申請します。この画面は説明のためのもので、nsec
      の入力欄はありません。元のアカウントの現役の端末は、「端末」の画面から、効く前に取り消せます。
    </p>
    <ul class="list">
      <li class="linked">
        <a class="rowlink" href={resolve("/devices")}>
          <span class="ic"><Icon name="phone" /></span>
          <span class="tx">
            <b>端末のページ</b>
            <span>別の端末からの移管の申請があれば、ここに表示されます。</span>
          </span>
          <span class="go"><Icon name="chev" /></span>
        </a>
      </li>
    </ul>

    <p class="error" role="note">
      <span class="note-title">{TRANSFER_DANGER.title}</span>
      {TRANSFER_DANGER.body}
    </p>

    <h2 class="section">取り込みのあとも知っておくこと</h2>
    <p class="warning" role="note">
      <span class="note-title">{TRANSFER_LIMIT.title}</span>
      {TRANSFER_LIMIT.body}
    </p>
  {/if}
</main>

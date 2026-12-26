<script module lang="ts">
  declare const RIME_UI_HARNESS: boolean;
</script>

<script lang="ts">
  // oxlint-disable import/max-dependencies -- ホームの入口。復旧キットと接続のシート、試しの入口の import がある
  import { asset, resolve } from "$app/paths";
  import { APP_NAME } from "#lib";
  import { kitOrigin } from "../lib/account/recovery-runtime.ts";
  import { app } from "../lib/ui/app.svelte.ts";
  import ConnectPanel from "../lib/ui/components/ConnectPanel.svelte";
  import ConnectResults from "../lib/ui/components/ConnectResults.svelte";
  import { createConnectFlow } from "../lib/ui/connect-flow.svelte.ts";
  import DeviceRevoked from "../lib/ui/components/DeviceRevoked.svelte";
  import NotReady from "../lib/ui/components/NotReady.svelte";
  import RecoveryReminder from "../lib/ui/components/RecoveryReminder.svelte";
  import RecoveryKitSheet from "../lib/ui/components/RecoveryKitSheet.svelte";
  import Starting from "../lib/ui/components/Starting.svelte";
  import { countKits, kitInProgress, MAX_BROWSERS_NOTE } from "../lib/ui/devices.ts";
  import { afterStartup } from "../lib/ui/sheet/availability.ts";
  import { SERVER_TROUBLE } from "../lib/ui/server-status.svelte.ts";
  import { createSheetController, type SheetGuard } from "../lib/ui/sheet/controller.svelte.ts";

  const self = $derived(
    app.list?.devices.find((device) => device.device_key === app.account?.key.publicKey),
  );
  // シートには読めた数だけを渡す（L73）。ホームの数と注意は、今までどおり一覧が無ければ 0 として扱う。
  const kits = $derived(countKits(app.list));
  const kitCount = $derived(kits ?? 0);
  const kitMaking = $derived(app.list?.devices.some(kitInProgress) === true);
  // シートの試しの入口（docs/ui-sheets.md 6.3）。試験用のビルドだけ。製品のビルドには入らない。
  const homeHarness = RIME_UI_HARNESS ? import("./ui-harness/HomeHarness.svelte") : undefined;
  let harnessGuard = $state<() => SheetGuard | null>();
  async function loadHarnessGuard(): Promise<void> {
    if (homeHarness !== undefined) ({ homeGuard: harnessGuard } = await homeHarness);
  }
  // oxlint-disable-next-line unicorn/prefer-top-level-await -- 部品の script では、最上位の await を使えない
  void loadHarnessGuard();
  // 接続の状態と送信はページが持つ（シートを閉じても残り、結果はこのページに出る。docs/ui-sheets.md 6.1 の UI-S3）。
  const connect = createConnectFlow();
  // ホームのシート（docs/ui-sheets.md 1 章・3.1）: 復旧キット（`/?sheet=kit`）と接続（`/?sheet=connect`）。試験用の
  // ビルドだけ、試しのシートも同じ制御に載せる（ページ単位の一つの制御。3.2）。
  const sheets = createSheetController({
    path: "/",
    kinds: RIME_UI_HARNESS ? { kit: {}, connect: {}, harness: {} } : { kit: {}, connect: {} },
    guard: () => (sheets.sheet?.kind === "connect" ? connect.guard : (harnessGuard?.() ?? null)),
    available: (target) => (target.kind === "harness" ? "ok" : afterStartup(app.phase)),
    working: () => connect.sending || connect.scanning || connect.bunker !== "",
  });
  // サーバーが依頼を受け取れないあいだは、通知の状態より先にそれを言う。
  const trouble = $derived(
    app.server.trouble === undefined ? undefined : SERVER_TROUBLE[app.server.trouble],
  );
  const activeBrowsers = $derived(
    app.list?.devices.filter((d) => d.kind === "browser" && d.state === "active").length ?? 0,
  );
</script>

<svelte:head>
  <title>{APP_NAME}</title>
</svelte:head>

<main>
  <h1>{app.phase === "ready" ? "ホーム" : APP_NAME}</h1>
  {#if sheets.pageNotice !== null}
    <p class="notice" role="status">{sheets.pageNotice}</p>
  {/if}

  {#if app.phase === "loading"}
    <Starting />
  {:else if app.phase === "failed"}
    <NotReady />
  {:else if app.phase === "none"}
    <p>Nostr の署名を、この端末とサーバーで分け合って守る NIP-46 リモート署名器です。</p>
    {#if app.info?.registration === "closed"}
      <p class="warning" role="status">
        このサーバーは新しいアカウントの登録を受け付けていません。既存のアカウントへの端末の追加と復旧は使えます。
      </p>
    {/if}
    <section class="card">
      <h2>はじめて使う</h2>
      <p class="muted">新しい鍵を作るか、いま使っている鍵（nsec）を取り込みます。</p>
      <div class="actions">
        <a class="button" href={resolve("/register")}>アカウントを登録する</a>
      </div>
    </section>
    <section class="card">
      <h2>ほかの端末のアカウントに加わる</h2>
      <p class="muted">すでに Rime を使っている端末から、この端末を追加してもらいます。</p>
      <div class="actions">
        <a class="button secondary" href={resolve("/join")}>この端末を追加してもらう</a>
      </div>
    </section>
    <section class="card">
      <h2>復旧キットから戻す</h2>
      <p class="muted">全端末を失ったときは、保存した復旧キットのファイルから復旧します。</p>
      <div class="actions">
        <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- 別オリジン（復旧キットのページ） -->
        <a class="button secondary" href={kitOrigin} rel="noopener noreferrer">
          復旧キットのページを開く
        </a>
      </div>
    </section>
  {:else if app.phase === "joining"}
    <p class="notice">この端末はまだアカウントへの追加が終わっていません。</p>
    <div class="actions">
      <a class="button" href={resolve("/join")}>追加を続ける</a>
    </div>
  {:else if app.phase === "registering"}
    <p class="notice">登録が途中で止まっています。続きから進められます。</p>
    <div class="actions">
      <a class="button" href={resolve("/register")}>登録を続ける</a>
    </div>
  {:else if app.phase === "revoked"}
    <DeviceRevoked />
  {:else if app.phase === "ready"}
    <RecoveryReminder />
    {#if app.persistent === false}
      <p class="warning" role="alert">
        <span class="note-title">保存データの保護が許可されていません</span>
        このブラウザは保存データの保護（persist）を許可しませんでした。ブラウザの都合で、この端末の持ち分が消えることがあります。復旧キットを作って保管してください。
      </p>
    {/if}
    <section class="hero" aria-labelledby="hero-title" aria-live="polite">
      <img class="deco" src={asset("favicon.svg")} alt="" />
      <p class="big" id="hero-title">
        <span
          class={app.push === "granted" && trouble === undefined ? "dot" : "dot warn"}
          aria-hidden="true"
        ></span>
        {trouble?.title ?? (app.push === "granted" ? "通知が届く状態です" : "通知がオフです")}
      </p>
      <p class="sub">
        {#if trouble !== undefined}
          {trouble.body}
        {:else if app.push === "granted"}
          この端末（{self?.name ??
            "名前なし"}）に、署名の確認の通知が届きます。届かないときは、下の「通知の診断」で確かめられます。
        {:else}
          この端末（{self?.name ??
            "名前なし"}）では、署名の確認が届きません。下の「通知」で有効にしてください。
        {/if}
      </p>
      <div class="legend">
        <span class={app.push === "granted" ? "chip ok" : "chip warn"}>
          通知 {app.push === "granted" ? "オン" : "オフ"}
        </span>
        <span class="chip">アカウント {app.account?.accountId.slice(0, 8)}…</span>
      </div>
    </section>
    <ul class="stat" aria-label="端末の数">
      <li>
        <b>{activeBrowsers}</b>
        <span>現役のブラウザ</span>
      </li>
      <li class:attn={kitCount === 0}>
        <b>{kitCount}</b>
        <span>復旧キット{kitCount > 0 ? "" : kitMaking ? "（作成中）" : "（なし）"}</span>
      </li>
    </ul>
    {#if kitCount === 0}
      <div class="warning">
        <p>
          {#if kitMaking}
            <span class="note-title">復旧キットは作成中です</span>
            まだ使えません。今の状態は「端末」のページの一覧で確かめてください。
          {:else}
            <span class="note-title">復旧キットがまだありません</span>
            全端末を失うと鍵を取り戻せません。いま作っておくと安心です。
          {/if}
        </p>
        <div class="actions">
          <button type="button" class="secondary small" onclick={() => void sheets.open("kit")}>
            復旧キットを作る
          </button>
        </div>
      </div>
    {/if}
    <p class="muted">{MAX_BROWSERS_NOTE}</p>
    <section class="card" aria-labelledby="notify-title">
      <h2 id="notify-title">通知</h2>
      {#if app.push === "granted"}
        <p class="success">
          通知は有効です。{trouble === undefined
            ? "要求が来るとロック画面に知らせます。"
            : "元に戻ると、また要求をロック画面に知らせます。"}
          {#if app.account?.api.protocol !== 2}内容は開くまで表示しません。{/if}
        </p>
      {:else if app.push === "denied"}
        <p class="warning">
          通知がブラウザで拒否されています。ブラウザの設定で許可すると、署名の確認が届きます。
        </p>
      {:else if app.push === "unsupported"}
        <p class="warning">
          このブラウザでは通知を使えません。iPhone では「ホーム画面に追加」した Rime
          から開いてください。
        </p>
      {:else}
        <p class="muted">通知を許可すると、署名の要求を受けたときに知らせられます。</p>
        <div class="actions">
          <button type="button" onclick={() => app.turnOnPush()}>通知を有効にする</button>
        </div>
      {/if}
      <p><a href={resolve("/diagnostics")}>通知の診断</a></p>
    </section>
    <section class="card" aria-labelledby="connect-title">
      <h2 id="connect-title">アプリをつなぐ</h2>
      <p class="muted">Nostr クライアントにつなぐための bunker URI を出すか、QR を読み取ります。</p>
      {#if sheets.sheet?.kind !== "connect"}
        <ConnectResults flow={connect} onOpen={() => void sheets.open("connect")} />
      {/if}
      <div class="actions">
        <button type="button" onclick={() => void sheets.open("connect")}>アプリをつなぐ</button>
        <a class="button secondary" href={resolve("/clients")}>つないだアプリを見る</a>
      </div>
    </section>
  {/if}
</main>

{#if sheets.sheet?.kind === "kit"}
  <RecoveryKitSheet controller={sheets} count={kits} making={kitMaking} />
{:else if sheets.sheet?.kind === "connect"}
  <ConnectPanel controller={sheets} flow={connect} />
{/if}

{#if homeHarness !== undefined}
  {#await homeHarness then { default: HomeHarness }}
    <HomeHarness {sheets} />
  {/await}
{/if}

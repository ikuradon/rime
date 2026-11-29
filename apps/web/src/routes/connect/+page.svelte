<script lang="ts">
  // oxlint-disable import/max-dependencies -- 接続の画面の配線の入口。読み取り・確認・両方の版の付与の部品の import がある
  import { resolve } from "$app/paths";
  import { app } from "../../lib/ui/app.svelte.ts";
  import { sharedOutboundEnabled } from "../../lib/signer/outbound.ts";
  import type { OutboundStatus, ReviewedConnection } from "../../lib/signer/outbound-results.ts";
  import { shortKey } from "../../lib/ui/client-meta.ts";
  import CopyBox from "../../lib/ui/components/CopyBox.svelte";
  import ConnectPreview from "../../lib/ui/components/ConnectPreview.svelte";
  import QrScanner from "../../lib/ui/components/QrScanner.svelte";
  import TemplateChoice from "../../lib/ui/components/TemplateChoice.svelte";
  import { templateCards } from "../../lib/ui/confirm-view.ts";
  import { describeError } from "../../lib/ui/messages.ts";
  import {
    readNostrConnect,
    templatePermissions,
    type NostrConnectInfo,
  } from "../../lib/ui/permissions.ts";
  import { pageSigner } from "../../lib/ui/signer.ts";
  import type { PermissionTemplate } from "../../lib/signer/templates.ts";

  let bunker = $state("");
  let error = $state("");
  let notice = $state("");
  let busy = $state(false);
  let pasted = $state("");
  let scanning = $state(false);
  // 確認した URI と、その表示内容を一緒に持つ。入力を変えたら破棄する。
  // `id` は確認ごとに変わり、権限の編集状態を確認の対象に結び付ける。
  let confirmed = $state<{ id: number; uri: string; info: NostrConnectInfo } | undefined>();
  let confirmations = 0;
  const shared = $derived(app.account?.api.protocol === 2);
  const outbound = $derived(
    shared && sharedOutboundEnabled && app.account !== undefined
      ? pageSigner(app.account).sharedOutbound
      : undefined,
  );
  let results = $state<Record<string, OutboundStatus>>({});
  let reviewed = $state<ReviewedConnection>();
  let reviewUnavailable = $state(false);
  const targetStatus = $derived(
    confirmed === undefined ? undefined : results[confirmed.info.client],
  );
  const mayApprove = $derived(
    !shared ||
      targetStatus?.kind === "missing" ||
      targetStatus?.kind === "released" ||
      targetStatus?.kind === "needs_input" ||
      (reviewed !== undefined &&
        reviewed.client === confirmed?.info.client &&
        reviewed.state !== "blocked"),
  );
  let template = $state<PermissionTemplate>("minimal");
  const chosen = $derived(
    confirmed === undefined
      ? undefined
      : templateCards(confirmed.info.requestedRaw).find((card) => card.id === template),
  );

  function confirm(uri: string, info: NostrConnectInfo): void {
    // 確認の対象が変わったら、テンプレートの選択も既定（最小）に戻す。
    template = "minimal";
    confirmed = { id: (confirmations += 1), uri, info };
    reviewed = undefined;
    reviewUnavailable = false;
    if (outbound !== undefined) {
      delete results[info.client];
      void check(info.client);
    }
  }

  async function check(client: string, manual = false): Promise<void> {
    const signer = outbound;
    if (signer === undefined) return;
    try {
      const status = await signer.check(client, manual);
      if (outbound === signer) results[client] = status;
    } catch {
      if (outbound === signer && manual) reviewUnavailable = true;
    }
  }

  async function reviewConnection(): Promise<void> {
    const target = confirmed;
    const signer = outbound;
    if (target === undefined || signer === undefined || busy) return;
    error = "";
    busy = true;
    reviewed = undefined;
    reviewUnavailable = false;
    try {
      const status = await signer.check(target.info.client, true);
      if (outbound !== signer || confirmed?.id !== target.id) return;
      results[target.info.client] = status;
      if (status.kind === "released") return;
      const review = await signer.review(target.info.client);
      if (outbound !== signer || confirmed?.id !== target.id) return;
      reviewed = review;
      reviewUnavailable = review === undefined;
    } catch {
      if (outbound === signer && confirmed?.id === target.id) reviewUnavailable = true;
    } finally {
      busy = false;
    }
  }

  $effect(() => {
    const signer = outbound;
    results = {};
    reviewed = undefined;
    reviewUnavailable = false;
    if (signer === undefined) return;
    let checking = false;
    const refresh = async (): Promise<void> => {
      if (checking || busy || document.visibilityState !== "visible") return;
      checking = true;
      try {
        const clients = await signer.list();
        if (outbound !== signer) return;
        const selected = confirmed?.info.client;
        if (selected !== undefined && !clients.includes(selected)) clients.push(selected);
        await Promise.all(clients.map((client) => check(client)));
      } finally {
        checking = false;
      }
    };
    const wake = (): void => {
      void refresh().catch(() => {});
    };
    queueMicrotask(wake);
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("pageshow", wake);
    const interval = setInterval(wake, 3000);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("pageshow", wake);
    };
  });

  const sessionText = {
    absent: "一覧にこのアプリの接続はありません。",
    known: "サーバーの接続一覧に登録されています。",
    logged_out: "接続一覧ではログアウト済みです。",
    blocked: "接続一覧ではブロックされています。",
  };

  function canReview(status: OutboundStatus | undefined): boolean {
    return (
      status?.kind === "unknown" ||
      (status?.kind === "completed" && (app.account?.api.now() ?? 0) >= status.deadline)
    );
  }

  async function makeBunker(): Promise<void> {
    const account = app.account;
    if (account === undefined || busy) return;
    busy = true;
    error = "";
    bunker = "";
    try {
      bunker = await pageSigner(account).createBunkerUri();
    } catch (cause) {
      error = describeError(cause);
    } finally {
      busy = false;
    }
  }

  function inspect(): void {
    // 読み取り中は貼り付けの確認をしない（確認の対象は一つだけ）。
    if (scanning) return;
    error = "";
    notice = "";
    const uri = pasted.trim();
    const info = readNostrConnect(uri);
    if (info === null) confirmed = undefined;
    else confirm(uri, info);
    if (info === null) {
      error =
        "nostrconnect:// の形式ではありません。クライアントが出したコードをそのまま貼ってください。";
    }
  }

  function startScan(): void {
    if (busy || scanning) return;
    error = "";
    notice = "";
    confirmed = undefined;
    scanning = true;
  }

  // 読んだ文字列は検査だけに使い、記録も遷移もしない。確認するまで接続は始めない。
  function scanned(text: string): void {
    if (!scanning) return;
    scanning = false;
    const info = readNostrConnect(text);
    if (info === null) {
      error =
        "接続用の QR コード（nostrconnect://）ではありません。下の欄にコードを貼り付けてください。";
      return;
    }
    pasted = text;
    confirm(text, info);
  }

  async function connect(): Promise<void> {
    const account = app.account;
    const target = confirmed;
    if (account === undefined || target === undefined || busy || !mayApprove) return;
    const review = reviewed;
    // 承認は送信の開始時に消費する。失敗の後は改めて内容を確認してから承認する。
    confirmed = undefined;
    reviewed = undefined;
    busy = true;
    error = "";
    try {
      if (shared) {
        if (outbound === undefined) return;
        const result = await outbound.connect(target.uri, template, review);
        if (app.account !== account) return;
        results[target.info.client] = result;
        if (result.kind === "completed") pasted = "";
        return;
      }
      const permissions = templatePermissions(template, target.info.requestedRaw);
      const result = await pageSigner(account).connectOutbound(target.uri, permissions);
      if (result.kind === "completed") {
        notice = "つながりました。クライアントの画面で確かめてください。";
        pasted = "";
      } else {
        error =
          "つなげませんでした。クライアントの Relay に届かなかった可能性があります。もう一度試す場合は、内容を確かめ直してから承認してください。";
      }
    } catch (cause) {
      error = describeError(cause);
    } finally {
      busy = false;
    }
  }
</script>

<svelte:head>
  <title>接続 | Rime</title>
</svelte:head>

<main>
  <h1>接続</h1>

  {#if app.phase !== "ready"}
    <p class="notice">登録済みの端末でだけ使えます。</p>
  {:else}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#if notice}<p class="success" role="status">{notice}</p>{/if}

    <section class="card">
      <h2>bunker URI を作る</h2>
      <p class="muted">
        Nostr クライアントの「リモート署名器でログイン」に貼り付けます。URI に含まれる secret
        は一回しか使えません。 使い終わったら、必要なときに作り直してください。
      </p>
      <div class="actions">
        <button type="button" onclick={makeBunker} disabled={busy}>bunker URI を作る</button>
      </div>
      {#if bunker !== ""}
        <CopyBox label="bunker URI" value={bunker} />
        <p class="warning">この URI を人に見せたり、公開の場に貼ったりしないでください。</p>
      {/if}
    </section>

    <section class="card">
      <h2>クライアントのコード（nostrconnect://）でつなぐ</h2>
      {#if shared && !sharedOutboundEnabled}
        <p class="notice" data-testid="outbound-unavailable">
          この版では、QR・貼り付けでの接続はまだ使えません。アプリの「リモート署名器でログイン」に、上で作った
          bunker URI を貼り付けてつないでください。
        </p>
      {:else}
        {#if shared}
          {#each Object.entries(results) as [client, result] (client)}
            {#if result.kind !== "missing"}
              <div class="notice" role="status">
                <strong>{shortKey(client)}</strong>
                {#if result.kind === "busy" || result.kind === "checking"}
                  <p>接続の結果を確認中です。</p>
                {:else if result.kind === "needs_input"}
                  <p>元のコードをもう一度入力すると、保存した予約を使って接続を続けられます。</p>
                {:else if result.kind === "unknown"}
                  <p>
                    接続の結果を確認できません。<a href={resolve("/clients")}>
                      接続一覧
                    </a>で状態を確認できます。
                  </p>
                  <button
                    type="button"
                    class="secondary"
                    disabled={busy}
                    onclick={() => {
                      void check(client, true);
                    }}
                  >
                    結果をもう一度確認
                  </button>
                {:else if result.kind === "released"}
                  <p>この接続の試行は終了しました。</p>
                {:else if result.kind === "completed"}
                  <p>接続の応答を確認しました。クライアントの画面で確かめてください。</p>
                {/if}
              </div>
            {/if}
          {/each}
        {/if}
        <p class="muted">
          クライアントが出した nostrconnect:// を貼り付けると、この端末から接続を始めます。
        </p>
        <label for="nc">nostrconnect://</label>
        <textarea
          id="nc"
          bind:value={pasted}
          oninput={() => {
            confirmed = undefined;
          }}
          spellcheck="false"
          rows="3"
          disabled={scanning}
          placeholder="nostrconnect://…"></textarea>
        {#if scanning}
          <QrScanner
            onText={scanned}
            pasteHint="下の欄にコードを貼り付けてください。"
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
          <button type="button" class="secondary" onclick={startScan} disabled={busy || scanning}>
            QR を読み取る
          </button>
          <button
            type="button"
            class="secondary"
            onclick={inspect}
            disabled={busy || scanning || pasted.trim() === ""}
          >
            内容を確かめる
          </button>
        </div>
        {#if confirmed !== undefined}
          {@const info = confirmed.info}
          <ConnectPreview {info} />
          <!-- 読み取り・貼り付けだけでは接続しない。カードを選んでから「つなぐ」（5.5、オーナーの決定 3）。 -->
          {#key confirmed.id}
            <TemplateChoice requested={info.requestedRaw} legacy={!shared} bind:template />
          {/key}
          {#if shared && canReview(targetStatus)}
            <button type="button" class="secondary" disabled={busy} onclick={reviewConnection}>
              接続一覧から今の状態を確認
            </button>
          {/if}
          {#if reviewed !== undefined}
            <p class="notice" role="status">{sessionText[reviewed.state]}</p>
          {:else if reviewUnavailable}
            <p class="notice" role="status">現在の接続状態を確認できません。</p>
          {/if}
          <div class="actions stack">
            {#if mayApprove}
              <button type="button" class="two" disabled={busy} onclick={connect}>
                <span>
                  {reviewed === undefined ? "つなぐ" : "新しい接続を承認"}（{chosen?.label}）
                </span>
                <small>{chosen?.grants}</small>
              </button>
            {/if}
            <button
              type="button"
              class="secondary"
              disabled={busy}
              onclick={() => {
                confirmed = undefined;
              }}
            >
              やめる
            </button>
          </div>
        {/if}
      {/if}
    </section>
  {/if}
</main>

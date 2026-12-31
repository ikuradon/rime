<script lang="ts">
  // oxlint-disable import/max-dependencies -- 履歴のページの入口。読み取りと表示の部品の import がある
  import type { JobOutcome } from "@rime/api-types";
  import { untrack } from "svelte";
  import { page } from "$app/state";
  import { app } from "../../lib/ui/app.svelte.ts";
  import type { AuditFeed } from "../../lib/ui/audit-feed.ts";
  import { NO_HELD, type HeldSecurity } from "../../lib/ui/audit-view.ts";
  import SecurityEvents from "../../lib/ui/components/SecurityEvents.svelte";
  import SignHistory from "../../lib/ui/components/SignHistory.svelte";
  import NotReady from "../../lib/ui/components/NotReady.svelte";
  import Starting from "../../lib/ui/components/Starting.svelte";
  import {
    checkHistory,
    HISTORY_PAGE,
    loadHistory,
    loadSecurityFeed,
    type CheckedHistory,
    type HistoryLoad,
  } from "../../lib/ui/history.ts";
  import { describeError } from "../../lib/ui/messages.ts";
  import { OLD_BELOW, READ_STALLED_NOTICE, tellStall } from "../../lib/ui/storage-stall.ts";

  type View = "sign" | "security";
  let chosen = $state<View>();
  // 通知やリンクから `?view=security` で開ける。
  const view = $derived<View>(
    chosen ?? (page.url.searchParams.get("view") === "security" ? "security" : "sign"),
  );

  let loaded = $state.raw<HistoryLoad>();
  let loadFailure = $state("");
  // 端末の記録にある要求の結果を、サーバに尋ねたもの。署名の一覧だけが使い、セキュリティの一覧は待たない。
  let checked = $state.raw<CheckedHistory>();
  let checking = $state(false);
  let limit = HISTORY_PAGE;
  // 確かめている間に画面へ戻った。二つ目の確かめは始めず、終わってから一度だけ読み直す。
  let returned = false;
  // oxlint-disable-next-line svelte/prefer-svelte-reactivity -- a cache of the server's answers, never shown itself
  const answers = new Map<string, JobOutcome>();
  let feed = $state.raw<AuditFeed>();
  let feedFailure = $state("");
  let feedDone = $state(false);
  let feedBusy = $state(false);
  let now = $state(0);
  // 端末の記録を待つ間に、保存が応答しなくなった。
  let stalled = $state(false);

  const held = $derived<HeldSecurity>(loaded?.held ?? NO_HELD);
  const names = $derived(
    new Map((app.list?.devices ?? []).map((device) => [device.device_key, device.name] as const)),
  );

  // 端末のログの読み取りは一度だけ。セキュリティの一覧も、端末がすでに持つ事実を重ねるのでこれを待つ。
  let signLoad: Promise<void> | undefined;
  const ensureSign = (): Promise<void> => (signLoad ??= readSign());

  // 読み取りは同時に 1 件だけ（`signBusy` の間は読み直さない）。世代の番号で、古い要求の結果が新しい結果を上書きしない。
  let signGeneration = 0;
  let signBusy = $state(false);

  /** 端末の記録の読み直し（失敗したあとの再試行）。読み取り中は何もしない。 */
  function retrySign(): void {
    if (signBusy) return;
    signLoad = undefined;
    void ensureSign();
  }

  async function readSign(): Promise<void> {
    const account = app.account;
    if (account === undefined) return;
    signGeneration += 1;
    const generation = signGeneration;
    signBusy = true;
    try {
      const result = await tellStall(loadHistory(account), (silent) => {
        stalled = silent;
      });
      if (generation !== signGeneration) return;
      loaded = result;
      loadFailure = "";
      void checkSign(generation);
    } catch (cause) {
      if (generation !== signGeneration) return;
      loadFailure = describeError(cause);
      checking = false;
    } finally {
      if (generation === signGeneration) {
        signBusy = false;
        now = account.api.now();
      }
    }
  }

  async function checkSign(generation = signGeneration): Promise<void> {
    const account = app.account;
    const shared = loaded?.shared;
    if (account === undefined || shared === undefined) return;
    checking = true;
    try {
      const result = await checkHistory(account, shared, limit, answers, (sign) => {
        if (generation === signGeneration) checked = { unknown: 0, rest: 0, ...checked, sign };
      });
      if (generation === signGeneration) checked = result;
    } finally {
      if (generation === signGeneration) checking = false;
      if (returned) {
        returned = false;
        retrySign();
      }
    }
  }

  function readOlder(): void {
    limit += HISTORY_PAGE;
    void checkSign();
  }

  async function readSecurity(): Promise<void> {
    const account = app.account;
    if (account === undefined || feedBusy) return;
    feedBusy = true;
    try {
      await ensureSign();
      feed = await loadSecurityFeed(account);
      feedFailure = "";
    } catch (cause) {
      feed = undefined;
      feedFailure = describeError(cause);
    } finally {
      feedDone = true;
      feedBusy = false;
      now = account.api.now();
    }
  }

  // 開いたままの間に、裏や別の端末で処理した要求も出す。
  function wake(): void {
    if (document.visibilityState !== "visible") return;
    if (checking) returned = true;
    else retrySign();
  }

  $effect(() => {
    if (app.phase !== "ready") return;
    untrack(() => {
      void ensureSign();
    });
    document.addEventListener("visibilitychange", wake);
    return () => {
      document.removeEventListener("visibilitychange", wake);
    };
  });

  // セキュリティの一覧は、開いたときに読む（サーバへの要求が増えるため）。
  $effect(() => {
    if (app.phase === "ready" && view === "security" && !untrack(() => feedDone)) {
      untrack(() => {
        void readSecurity();
      });
    }
  });

  $effect(() => {
    const account = app.account;
    if (app.phase !== "ready" || view !== "sign" || !loaded?.recorded || account === undefined)
      return;
    const update = () => {
      now = account.api.now();
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  });
</script>

<svelte:head>
  <title>履歴 | Rime</title>
</svelte:head>

{#snippet waiting()}
  <p role="status">{stalled ? READ_STALLED_NOTICE : "読み込んでいます…"}</p>
{/snippet}

<main>
  <h1>履歴</h1>
  {#if app.phase === "loading"}
    <Starting />
  {:else if app.phase !== "ready"}
    <NotReady />
  {:else}
    <div class="seg" role="tablist" aria-label="履歴の種類">
      <button
        type="button"
        role="tab"
        id="tab-sign"
        aria-selected={view === "sign"}
        aria-controls="panel-sign"
        onclick={() => (chosen = "sign")}
      >
        署名・暗号
      </button>
      <button
        type="button"
        role="tab"
        id="tab-security"
        aria-selected={view === "security"}
        aria-controls="panel-security"
        onclick={() => (chosen = "security")}
      >
        セキュリティ
      </button>
    </div>

    {#if stalled && (view === "sign" ? loaded !== undefined : feedDone)}
      <p class="error" role="alert">{READ_STALLED_NOTICE}{OLD_BELOW}</p>
    {/if}
    {#if view === "sign"}
      <div role="tabpanel" id="panel-sign" aria-labelledby="tab-sign">
        {#if loadFailure !== ""}
          <p class="error" role="alert">{loadFailure}</p>
          <div class="actions">
            <button type="button" class="secondary" onclick={retrySign} disabled={signBusy}>
              端末の記録を読み直す
            </button>
          </div>
        {:else if loaded === undefined}
          {@render waiting()}
        {:else if !loaded.recorded}
          <section class="card">
            <h2>この形式のアカウントでは、署名の履歴を出せません</h2>
            <p class="muted">
              署名・暗号化・復号の履歴は、共有の確認に対応した形式のアカウントで記録します。「セキュリティ」の出来事は、このアカウントでも見られます。
            </p>
          </section>
        {:else}
          <SignHistory
            view={checked?.sign ?? loaded.sign}
            {now}
            {checking}
            incomplete={checked !== undefined && checked.unknown + checked.rest > 0}
          />
          {#if checked !== undefined && checked.unknown > 0}
            <p class="notice" role="status">
              結果を確かめられない要求が {checked.unknown} 件あります。成功には数えず、一覧にも出していません。
            </p>
            <div class="actions">
              <button
                type="button"
                class="secondary"
                onclick={() => void checkSign()}
                disabled={checking || signBusy}
              >
                もう一度確かめる
              </button>
            </div>
          {/if}
          {#if checked !== undefined && checked.rest > 0}
            <div class="actions">
              <button
                type="button"
                class="secondary"
                onclick={readOlder}
                disabled={checking || signBusy}
              >
                さらに前の要求を読む（残り {checked.rest} 件）
              </button>
            </div>
          {/if}
        {/if}
      </div>
    {:else}
      <div role="tabpanel" id="panel-security" aria-labelledby="tab-security">
        {#if !feedDone}
          {@render waiting()}
        {:else}
          <SecurityEvents
            {feed}
            {held}
            context={{ self: app.account?.key.publicKey, names }}
            {now}
            failure={feedFailure}
            heldFailure={loadFailure}
            onRetry={retrySign}
            retrying={signBusy}
            onRetryFeed={() => void readSecurity()}
            retryingFeed={feedBusy}
          />
        {/if}
      </div>
    {/if}
  {/if}
</main>

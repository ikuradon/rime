<script lang="ts">
  // oxlint-disable import/max-dependencies -- アプリの一覧の配線の入口。操作ごとの部品と文言の import がある
  import { untrack } from "svelte";
  import { SvelteMap } from "svelte/reactivity";
  import { listenAccount } from "../../lib/ui/account-channel.ts";
  import { app } from "../../lib/ui/app.svelte.ts";
  import { LogoutStopped } from "../../lib/ui/client-logout.ts";
  import {
    approveClient,
    listClients,
    logoutClient,
    resumeApprovals,
    resumeLogouts,
    restrictClient,
    type ClientRow,
    type ClientSettings,
  } from "../../lib/ui/clients.ts";
  import PermissionEditor from "../../lib/ui/components/PermissionEditor.svelte";
  import { alwaysConfirmKinds, kindLabel } from "../../lib/ui/kinds.ts";
  import { describeError, failureCode } from "../../lib/ui/messages.ts";
  import { describePermissions, MINIMAL_PERMISSIONS } from "../../lib/ui/permissions.ts";
  import type { Permissions } from "../../lib/policy/index.ts";

  let rows = $state<ClientRow[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let notice = $state("");
  let busy = $state(false);
  let ending = $state<string>();
  const stopped = new SvelteMap<string, string>();
  const stoppedWithoutRow = $derived(
    [...stopped].filter(([client]) => !rows.some((row) => row.client === client)),
  );
  // 開いたフォームは、利用者に見せた行の世代に束縛する。
  let editing = $state<
    { client: string; kind: "unblock" | "reauthorize"; generation: number } | undefined
  >();

  function settings(): ClientSettings | undefined {
    const account = app.account;
    if (account === undefined) return undefined;
    return {
      api: account.api,
      log: account.log,
      accountId: account.accountId,
      signerKey: account.identity.signer.groupKey,
    };
  }

  async function readRows(current: ClientSettings): Promise<void> {
    try {
      rows = await listClients(current);
      for (const row of rows) {
        if (row.session?.state === "logged_out" || row.session?.state === "blocked")
          stopped.delete(row.client);
      }
    } catch (cause) {
      error ||= describeError(cause);
    } finally {
      loaded = true;
    }
  }

  async function continueApprovals(current: ClientSettings): Promise<void> {
    try {
      if ((await resumeApprovals(current)) > 0) notice ||= "中断していた承認を完了しました。";
    } catch (cause) {
      error ||= `中断していた承認を完了できませんでした。${describeError(cause)}`;
    }
  }

  function showLogoutFailure(cause: unknown): void {
    const message = `ログアウトを完了できませんでした。${describeError(cause)}`;
    if (cause instanceof LogoutStopped && cause.code !== "conflict") {
      stopped.set(
        cause.client,
        message +
          " 一覧から再試行できます。接続アプリ側に切断操作があれば、そちらからも切断できます。",
      );
    } else {
      error ||= message;
    }
  }

  async function reload(): Promise<void> {
    const current = settings();
    if (current === undefined || busy) return;
    busy = true;
    error = "";
    try {
      await continueApprovals(current);
      try {
        const results = await resumeLogouts(current);
        for (const result of results) {
          if (result.status === "failed") showLogoutFailure(result.cause);
        }
        if (results.some((result) => result.status === "completed"))
          notice = "中断していたログアウトを完了しました。";
      } catch (cause) {
        showLogoutFailure(cause);
      }
      await readRows(current);
    } finally {
      busy = false;
    }
  }

  $effect(() => {
    if (app.phase !== "ready") return;
    void untrack(reload);
    const wake = () => {
      if (document.visibilityState === "visible") void reload();
    };
    const stop = listenAccount(["sync"], wake);
    document.addEventListener("visibilitychange", wake);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", wake);
    };
  });

  async function run(
    action: (current: ClientSettings) => Promise<void>,
    done: string,
    logout?: string,
  ): Promise<void> {
    const current = settings();
    if (current === undefined || busy) return;
    busy = true;
    ending = logout;
    if (logout !== undefined) stopped.delete(logout);
    error = "";
    notice = "";
    try {
      await action(current);
      notice = done;
      editing = undefined;
    } catch (cause) {
      // 世代の不一致は、別の端末が先に変えた。フォームを閉じ、取り直した最新の状態から再判断してもらう。
      if (failureCode(cause) === "conflict") {
        editing = undefined;
        error = "別の操作と重なりました。最新の一覧を確かめてから、もう一度操作してください。";
      } else if (logout === undefined) {
        error = describeError(cause);
      } else showLogoutFailure(cause);
    } finally {
      if (logout === undefined) await continueApprovals(current);
      await readRows(current);
      ending = undefined;
      busy = false;
    }
  }

  const restrict = (row: ClientRow, effect: "block" | "revoke", done: string) =>
    run(
      (current) => restrictClient(current, row.client, effect, row.session?.generation ?? 0),
      done,
    );

  const logout = (row: ClientRow) =>
    run((current) => logoutClient(current, row), "ログアウトしました。", row.client);

  function approve(permissions: Permissions): void {
    const target = editing;
    if (target === undefined) return;
    void run(
      async (current) => {
        await approveClient(current, target.client, target.kind, permissions, target.generation);
      },
      target.kind === "unblock" ? "ブロックを解除しました。" : "権限を設定し直しました。",
    );
  }

  // 共有（API 版 2）か、従来（版 1。既定）か。判断の仕組みが違うので、説明も分ける。
  const shared = $derived(app.account?.api.protocol === 2);
  const SHARED_NOTICE =
    "版 2 の自動署名に反映されるのは、「イベントに署名する」と kind の範囲だけです。暗号などのほかのスイッチは反映されません。適用すると、このアプリですでに「今後自動」にした相手ごとの暗号の許可は消え、次に頼まれたときにまた確認します。";

  function short(key: string): string {
    return `${key.slice(0, 8)}…${key.slice(-6)}`;
  }
</script>

<svelte:head>
  <title>アプリ | Rime</title>
</svelte:head>

<main>
  <h1>アプリ</h1>

  {#if app.phase !== "ready"}
    <p class="notice">登録済みの端末でだけ使えます。</p>
  {:else}
    <p class="lead">
      この署名器につないだことのある Nostr
      クライアント（アプリ）です。権限をここで確かめ、変えられます。
    </p>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#each stoppedWithoutRow as [client, message] (client)}
      <p class="error" role="alert">{short(client)} {message}</p>
    {/each}
    {#if notice}<p class="success" role="status">{notice}</p>{/if}
    <div class="actions">
      <button type="button" class="secondary" onclick={reload} disabled={busy}>
        一覧を更新する
      </button>
    </div>

    {#if !loaded}
      <p role="status">読み込んでいます…</p>
    {:else if rows.length === 0}
      <p class="notice">
        まだアプリはありません。ホームの「アプリをつなぐ」から、bunker URI
        を作ってつないでください。
      </p>
    {/if}

    <ul class="plain">
      {#each rows as row (row.client)}
        <li class="card">
          <div class="row">
            <div>
              <span class="mono" title={row.client}>{short(row.client)}</span>
              {#if row.blocked}
                <span class="badge bad">ブロック中</span>
              {:else if ending === row.client || row.logoutPending}
                <span class="badge" role="status">ログアウト中</span>
              {:else if row.session?.state === "logged_out"}
                <span class="badge">ログアウト済み</span>
              {:else if row.connected && row.session?.state === "known"}
                <span class="badge ok">接続中</span>
              {:else}
                <span class="badge">同期中</span>
              {/if}
              <div class="muted">
                {#if row.blocked}
                  イベントは受け付けません。解除するには、権限を選んで承認し直します。
                {:else if row.permissions !== undefined && row.connected}
                  {describePermissions(row.permissions)}
                {:else}
                  許可はありません。
                {/if}
              </div>
            </div>
          </div>
          {#if stopped.has(row.client)}
            <p class="error" role="alert">{stopped.get(row.client)}</p>
          {/if}
          {#if editing?.client === row.client}
            <PermissionEditor
              initial={row.permissions !== undefined && row.permissions.methods.length > 0
                ? row.permissions
                : MINIMAL_PERMISSIONS}
              submitLabel={editing.kind === "unblock" ? "解除して承認する" : "この権限にする"}
              {busy}
              notice={shared ? SHARED_NOTICE : undefined}
              onsubmit={approve}
              oncancel={() => {
                editing = undefined;
              }}
            />
          {:else}
            <div class="actions">
              {#if row.blocked}
                <button
                  type="button"
                  disabled={busy}
                  onclick={() =>
                    (editing = {
                      client: row.client,
                      kind: "unblock",
                      generation: row.session?.generation ?? 0,
                    })}
                >
                  ブロックを解除する
                </button>
              {:else}
                {#if row.connected && row.session?.state === "known" && !row.logoutPending}
                  <button
                    type="button"
                    class="secondary"
                    disabled={busy}
                    onclick={() =>
                      (editing = {
                        client: row.client,
                        kind: "reauthorize",
                        generation: row.session?.generation ?? 0,
                      })}
                  >
                    権限を変える
                  </button>
                  <button
                    type="button"
                    class="secondary"
                    disabled={busy}
                    onclick={() => restrict(row, "revoke", "権限を取り消しました。")}
                  >
                    権限を取り消す
                  </button>
                {/if}
                {#if row.logoutPending || row.session?.state === "known"}
                  <button
                    type="button"
                    class="secondary"
                    disabled={busy}
                    onclick={() => logout(row)}
                  >
                    {row.logoutPending || stopped.has(row.client)
                      ? "ログアウトを再試行する"
                      : "ログアウトさせる"}
                  </button>
                {/if}
                <button
                  type="button"
                  class="danger"
                  disabled={busy}
                  onclick={() => restrict(row, "block", "ブロックしました。")}
                >
                  ブロックする
                </button>
              {/if}
            </div>
          {/if}
        </li>
      {/each}
    </ul>
    {#if shared}
      <h2 class="section">どのアプリでも、いつも毎回確認する種類</h2>
      <p class="muted small">
        次の種類は、権限を変えても「今後自動」にはできません。署名のたびに確認します。
      </p>
      <ul class="list" aria-label="いつも毎回確認する種類の一覧">
        {#each alwaysConfirmKinds() as kind (kind)}
          <li class="locked">
            <span class="tx"><b>{kindLabel(kind)}</b></span>
            <span class="chip warn">毎回確認</span>
          </li>
        {/each}
      </ul>
    {:else}
      <p class="notice" data-testid="legacy-note">
        この署名器は従来の方式（版 1）です。ここで選んだメソッドと kind
        の範囲は、そのまま確認なしで許可されます（プロフィール・フォローなどの kind
        も、範囲に入れれば確認なしで署名します）。
      </p>
    {/if}
    <h2 class="section">常に拒否</h2>
    <ul class="list" aria-label="常に拒否する種類の一覧">
      <li>
        <span class="tx">
          <b>{kindLabel(24133)}・未対応のメソッド</b>
          <span>アプリの許可や確認でも通しません。</span>
        </span>
        <span class="chip bad">拒否</span>
      </li>
    </ul>
  {/if}
</main>

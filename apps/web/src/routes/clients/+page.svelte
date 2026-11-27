<script lang="ts">
  import { untrack } from "svelte";
  import { app } from "../../lib/ui/app.svelte.ts";
  import {
    approveClient,
    listClients,
    resumeApprovals,
    restrictClient,
    type ClientRow,
    type ClientSettings,
  } from "../../lib/ui/clients.ts";
  import PermissionEditor from "../../lib/ui/components/PermissionEditor.svelte";
  import { describeError, failureCode } from "../../lib/ui/messages.ts";
  import { describePermissions, MINIMAL_PERMISSIONS } from "../../lib/ui/permissions.ts";
  import type { Permissions } from "../../lib/policy/index.ts";

  let rows = $state<ClientRow[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let notice = $state("");
  let busy = $state(false);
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

  async function reload(): Promise<void> {
    const current = settings();
    if (current === undefined) return;
    try {
      // 前回中断した承認があれば、同じ操作を引き継いで完了させる。
      try {
        if ((await resumeApprovals(current)) > 0) notice = "中断していた承認を完了しました。";
      } catch (cause) {
        error = `中断していた承認を完了できませんでした。${describeError(cause)}`;
      }
      rows = await listClients(current);
    } catch (cause) {
      error = describeError(cause);
    } finally {
      loaded = true;
    }
  }

  $effect(() => {
    if (app.phase === "ready") void untrack(reload);
  });

  async function run(
    action: (current: ClientSettings) => Promise<void>,
    done: string,
  ): Promise<void> {
    const current = settings();
    if (current === undefined || busy) return;
    busy = true;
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
        error =
          "別の端末が先にこのクライアントの状態を変えました。最新の一覧を読み込みました。もう一度確かめてから操作してください。";
      } else {
        error = describeError(cause);
      }
    } finally {
      busy = false;
      await reload();
    }
  }

  const restrict = (row: ClientRow, effect: "logout" | "block" | "revoke", done: string) =>
    run(
      (current) => restrictClient(current, row.client, effect, row.session?.generation ?? 0),
      done,
    );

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

  function short(key: string): string {
    return `${key.slice(0, 8)}…${key.slice(-6)}`;
  }
</script>

<svelte:head>
  <title>クライアント | Rime</title>
</svelte:head>

<main>
  <h1>クライアント</h1>

  {#if app.phase !== "ready"}
    <p class="notice">登録済みの端末でだけ使えます。</p>
  {:else}
    <p class="muted">この署名器につないだことのある Nostr クライアントです。</p>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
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
        まだクライアントはありません。「接続」のページで bunker URI を作ってつないでください。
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
              {:else if row.connected}
                <span class="badge ok">接続中</span>
              {:else}
                <span class="badge">ログアウト済み</span>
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
          {#if editing?.client === row.client}
            <PermissionEditor
              initial={row.permissions !== undefined && row.permissions.methods.length > 0
                ? row.permissions
                : MINIMAL_PERMISSIONS}
              submitLabel={editing.kind === "unblock" ? "解除して承認する" : "この権限にする"}
              {busy}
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
                {#if row.connected}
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
                  <button
                    type="button"
                    class="secondary"
                    disabled={busy}
                    onclick={() => restrict(row, "logout", "ログアウトしました。")}
                  >
                    ログアウトさせる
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
  {/if}
</main>

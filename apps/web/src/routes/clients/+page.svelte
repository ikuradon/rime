<script lang="ts">
  // oxlint-disable import/max-dependencies, eslint/max-lines -- アプリの一覧の配線の入口。操作ごとの部品と文言の import と、縮小・切断の状態がある
  import { untrack } from "svelte";
  import { SvelteMap } from "svelte/reactivity";
  import { listenAccount } from "../../lib/ui/account-channel.ts";
  import { app } from "../../lib/ui/app.svelte.ts";
  import { LogoutStopped } from "../../lib/ui/client-logout.ts";
  import {
    approveClient,
    listClients,
    logoutClient,
    reapprovalPending,
    resumeApprovals,
    resumeLogouts,
    restrictClient,
    type ClientRow,
    type ClientSettings,
  } from "../../lib/ui/clients.ts";
  import { NO_META } from "../../lib/ui/client-meta.ts";
  import {
    NarrowedOnly,
    revokeRange,
    revokeScope,
    saveGrant,
    setSignKind,
    type NarrowResult,
  } from "../../lib/ui/client-permissions.ts";
  import {
    clientStatus,
    cryptoGrants,
    kindSwitches,
    lastUsedText,
    SHARED_GRANT_NOTE,
    SHARED_KIND_NOTE,
    type CryptoGrant,
    kindShortName,
    largeRanges,
    type RangeSummary,
  } from "../../lib/ui/client-view.ts";
  import Icon from "../../lib/ui/components/Icon.svelte";
  import PermissionEditor from "../../lib/ui/components/PermissionEditor.svelte";
  import TemplateChoice from "../../lib/ui/components/TemplateChoice.svelte";
  import UnverifiedClient from "../../lib/ui/components/UnverifiedClient.svelte";
  import { alwaysConfirmKinds, kindLabel, kindName } from "../../lib/ui/kinds.ts";
  import { describeError, failureCode } from "../../lib/ui/messages.ts";
  import {
    describePermissions,
    formatKindRanges,
    MINIMAL_PERMISSIONS,
  } from "../../lib/ui/permissions.ts";
  import { expandTemplate, type PermissionTemplate } from "../../lib/signer/templates.ts";
  import type { Permissions } from "../../lib/policy/index.ts";
  import { reduces } from "../../lib/ui/kind-grants.ts";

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
    | {
        client: string;
        kind: "unblock" | "reauthorize";
        generation: number;
        /** 承認し直しのフォームを開いたときの行（権限と接続の位置の照合、減らす編集の判定に使う）。 */
        row?: ClientRow;
      }
    | undefined
  >();
  // 権限の欄を開いているアプリ、切断の確認を出しているアプリ。
  let open = $state<string>();
  // 切断の確認は、開いた時点の行（サーバの行の世代とログ上の接続の位置）に固定する（5.6）。
  let confirming = $state<ClientRow>();
  /**
   * 2 段の縮小（取り消し → 残す許可の承認し直し）の様子（N2）。一覧ではなく、自分の操作と再開の結果（書いた記録）で決める:
   * narrowing: 操作中。revoked: 残す許可が無く、取り消しだけ。reapproved: 残す許可を確定した。
   * pending: 承認し直しが保存されていて再開できる。stopped: 承認し直しは止まった（取り消したまま）。
   * unknown: 保存した承認し直しが、この画面の知らないところで片付いた（結果を確かめられない）。
   * 一覧の取得の失敗では変えず、「確かめられない」として別に出す（`listFailed`）。
   */
  let narrowing = $state<{
    client: string;
    phase: "narrowing" | "revoked" | "reapproved" | "pending" | "stopped" | "unknown";
    /** 自分の revoke の確定位置（承認し直しの保留を見分ける）。 */
    narrowedAt?: number;
  }>();
  // 最後の一覧の取得に失敗した（表示している行は古いかもしれない）。
  let listFailed = $state(false);

  // 版 2 の解除で選ぶテンプレート（既定は最小）。
  let template = $state<PermissionTemplate>("minimal");
  let now = $state(0);
  const active = $derived(rows.filter((row) => !clientStatus(row, false).ended));
  const ended = $derived(rows.filter((row) => clientStatus(row, false).ended));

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
      listFailed = false;
      now = current.api.now();
      closeStaleConfirmation();
      for (const row of rows) {
        if (row.session?.state === "logged_out" || row.session?.state === "blocked")
          stopped.delete(row.client);
      }
    } catch (cause) {
      listFailed = true;
      error ||= describeError(cause);
    } finally {
      loaded = true;
    }
  }

  /** 確認を開いたあとで、同じアプリの接続が変わっていたら（切断・再接続・block など）確認を閉じる。 */
  function closeStaleConfirmation(): void {
    const shown = confirming;
    if (shown === undefined) return;
    const latest = rows.find((row) => row.client === shown.client);
    if (
      latest?.session?.generation === shown.session?.generation &&
      latest?.session?.state === shown.session?.state &&
      latest?.connectionSeq === shown.connectionSeq &&
      latest?.blocked === shown.blocked
    )
      return;
    confirming = undefined;
    notice = "";
    error ||=
      "このアプリの接続が変わったため、切断の確認を閉じました。一覧を確かめてから、もう一度操作してください。";
  }

  /**
   * 中断した承認を再開する（操作のあと・一覧の更新・同期・「承認し直しを続ける」のすべての入口）。
   * 2 段の縮小の承認し直し（`narrowing.narrowedAt` に結び付いた保留）の結果は、縮小の様子に反映する。
   */
  async function continueApprovals(current: ClientSettings): Promise<void> {
    const target = narrowing?.narrowedAt === undefined ? undefined : { ...narrowing };
    let outcome: "done" | "failed" | undefined;
    let mine: unknown;
    const ours = (op: { client: string; shown?: { narrowedAt?: number } }) =>
      target !== undefined &&
      op.client === target.client &&
      op.shown?.narrowedAt === target.narrowedAt;
    try {
      const done = await resumeApprovals(current, (op, failure) => {
        if (!ours(op)) return;
        outcome = failure === undefined ? "done" : "failed";
        mine = failure;
      });
      if (done - (outcome === "done" ? 1 : 0) > 0) notice ||= "中断していた承認を完了しました。";
    } catch (cause) {
      if (cause !== mine)
        error ||= `中断していた承認を完了できませんでした。${describeError(cause)}`;
    } finally {
      settleNarrowing(current, target, outcome);
    }
  }

  /** 再開の結果（自分の記録）と、保留が残っているかから、縮小のあとの様子を決め直す。一覧は見ない。 */
  function settleNarrowing(
    current: ClientSettings,
    target: typeof narrowing,
    outcome: "done" | "failed" | undefined,
  ): void {
    const at = target?.narrowedAt;
    if (target === undefined || at === undefined) return;
    // その間に別の操作を始めていたら、古い様子で上書きしない。
    if (narrowing?.client !== target.client || narrowing.narrowedAt !== at) return;
    if (outcome === "done") narrowing = { ...target, phase: "reapproved" };
    else if (reapprovalPending(current, target.client, at))
      narrowing = { ...target, phase: "pending" };
    else if (outcome === "failed") narrowing = { ...target, phase: "stopped" };
    else if (target.phase === "pending") narrowing = { ...target, phase: "unknown" };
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
    narrows?: string,
  ): Promise<void> {
    const current = settings();
    if (current === undefined || busy) return;
    busy = true;
    narrowing = narrows === undefined ? undefined : { client: narrows, phase: "narrowing" };
    ending = logout;
    // 確認（切断）は押した時点で使い終わる。失敗したら、一覧の再試行から操作し直す。
    confirming = undefined;
    if (logout !== undefined) stopped.delete(logout);
    error = "";
    notice = "";
    try {
      await action(current);
      notice = done;
      editing = undefined;
      // 縮小の結果は action が決める（`narrowed`）。決めなかったら、縮小中の表示を消す。
      if (narrowing?.phase === "narrowing") narrowing = undefined;
    } catch (cause) {
      if (narrowing?.phase === "narrowing") narrowing = undefined;
      // 世代の不一致は、別の端末が先に変えた。フォームを閉じ、取り直した最新の状態から再判断してもらう。
      if (cause instanceof NarrowedOnly) {
        // 取り消しは確定した。承認し直しが保留か、止まったかは、自分の操作の結果から決める（一覧は見ない）。
        editing = undefined;
        narrowing = {
          client: cause.client,
          phase: cause.pending ? "pending" : "stopped",
          narrowedAt: cause.narrowedAt,
        };
      } else if (failureCode(cause) === "conflict") {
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

  /** 2 段の縮小の結果（自分の記録）を、縮小の様子にする。 */
  function narrowed(client: string, result: NarrowResult | "widened"): void {
    if (result !== "widened") narrowing = { client, phase: result };
  }

  function approve(permissions: Permissions): void {
    const target = editing;
    if (target === undefined) return;
    // 承認し直しは、フォームを開いたときの行に束縛する（合計が減るなら狭める記録を先に書く、I3b-2t）。
    const shown = target.row;
    const narrows =
      target.kind === "reauthorize" &&
      shown !== undefined &&
      reduces(shown.permissionsV2 ?? shown.permissions ?? { methods: [], kinds: [] }, permissions);
    void run(
      async (current) => {
        if (target.kind === "reauthorize" && shown !== undefined)
          narrowed(target.client, await saveGrant(current, shown, permissions));
        else
          await approveClient(current, target.client, target.kind, permissions, target.generation);
      },
      target.kind === "unblock" ? "ブロックを解除しました。" : "権限を設定し直しました。",
      undefined,
      narrows ? target.client : undefined,
    );
  }

  /** 版 2: 旧版の大きな範囲をまとめて取り消す（2 段の縮小）。 */
  function revokeWholeRange(row: ClientRow, range: RangeSummary): void {
    void run(
      async (current) => narrowed(row.client, await revokeRange(current, row, range)),
      `旧版の範囲 kind ${range.from}-${range.to} を取り消しました。`,
      undefined,
      row.client,
    );
  }

  /** 保留中の承認し直しを、その場で続ける（N2）。結果は再開が書いた記録から決める。 */
  async function resumeReapproval(): Promise<void> {
    const current = settings();
    if (current === undefined || busy) return;
    busy = true;
    error = "";
    notice = "";
    try {
      await continueApprovals(current);
      await readRows(current);
    } finally {
      busy = false;
    }
  }

  /** 版 2 の解除: 選んだテンプレートを、接続と同じ `expandTemplate` で展開して承認し直す。 */
  function unblockShared(): void {
    const target = editing;
    if (target === undefined) return;
    const chosen = template;
    void run(async (current) => {
      await approveClient(
        current,
        target.client,
        "unblock",
        expandTemplate(chosen, null),
        target.generation,
      );
    }, "ブロックを解除しました。");
  }

  function setKind(row: ClientRow, kind: number, on: boolean): void {
    void run(
      (current) => setSignKind(current, row, kind, on),
      on
        ? `「${kindName(kind)}」を確認なしで署名するようにしました。`
        : `「${kindName(kind)}」を、署名のたびに確認するようにしました。`,
    );
  }

  function revokeGrant(row: ClientRow, grant: CryptoGrant): void {
    void run(
      (current) => revokeScope(current, row.client, { method: grant.method, peer: grant.peer }),
      `「${grant.title}」の許可を取り消しました。次に頼まれたときに、また確認します。`,
    );
  }

  // 共有（API 版 2）か、従来（版 1。既定）か。判断の仕組みが違うので、説明も分ける。
  const shared = $derived(app.account?.api.protocol === 2);
  const userKey = $derived(app.account?.identity.user.groupKey ?? "");

  function short(key: string): string {
    return `${key.slice(0, 8)}…${key.slice(-6)}`;
  }
</script>

<svelte:head>
  <title>アプリ | Rime</title>
</svelte:head>

<main>
  <h1>接続アプリ</h1>

  {#if app.phase !== "ready"}
    <p class="notice">登録済みの端末でだけ使えます。</p>
  {:else}
    <p class="lead">
      あなたの署名を使えるアプリ（Nostr
      クライアント）です。名前やサイトはアプリの申告で、確かめられていません。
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

    {#snippet appCard(row: ClientRow)}
      {@const status = clientStatus(row, ending === row.client)}
      {@const switches = kindSwitches(row)}
      <li class="card app-card" data-status={status.id}>
        <UnverifiedClient meta={NO_META} client={row.client} />
        <div class="legend app-states">
          <span class={`badge ${status.tone}`} data-testid="status">
            {#if status.id === "blocked"}<Icon name="x" size="s" />
            {:else if status.id === "connected"}<Icon name="check" size="s" />
            {:else if status.id === "reauthorize"}<Icon name="warn" size="s" />
            {:else if status.id === "syncing" || status.id === "logging_out"}<Icon
                name="refresh"
                size="s"
              />
            {/if}
            {status.label}
          </span>
        </div>
        {#if status.detail !== ""}<p class="muted small">{status.detail}</p>{/if}
        {#if status.id === "connected"}
          {#if shared}
            <p class="kv">
              <span class="kv-key">この端末で確認できた最後の利用</span>
              <span class="kv-val" data-testid="last-used">{lastUsedText(row, now)}</span>
            </p>
            <p class="kv">
              <span class="kv-key">確認なしで署名</span>
              <span class="kv-val">
                {[
                  ...switches.filter((item) => item.on).map((item) => kindShortName(item.kind)),
                  ...largeRanges(row).map(({ from, to }) => `旧版の範囲 kind ${from}-${to}`),
                ].join("、") || "なし（署名のたびに確認）"}
              </span>
            </p>
          {:else if row.permissions !== undefined}
            <p class="kv">
              <span class="kv-key">確認なしで許すこと</span>
              <span class="kv-val">{describePermissions(row.permissions)}</span>
            </p>
          {/if}
        {/if}
        {#if narrowing?.client === row.client}
          <div data-testid="narrowing" data-phase={narrowing.phase}>
            {#if narrowing.phase === "narrowing"}
              <p class="notice" role="status">
                許可を取り消してから、残す許可を承認し直しています。その間は、残す許可も一時的に止まります。
              </p>
            {:else if narrowing.phase === "revoked"}
              <p class="success" role="status">
                残す許可は無いので、このアプリの許可を取り消しました。
              </p>
            {:else if narrowing.phase === "reapproved"}
              <p class="success" role="status">許可を取り消し、残す許可を承認し直しました。</p>
            {:else if narrowing.phase === "pending"}
              <p class="warning" role="status">
                許可は取り消しました。残す許可の承認し直しが保留中です（その間、残す許可は止まっています）。
              </p>
              <div class="actions">
                <button type="button" disabled={busy} onclick={resumeReapproval}>
                  承認し直しを続ける
                </button>
              </div>
            {:else if narrowing.phase === "stopped"}
              <p class="warning" role="alert">
                許可は取り消しましたが、残す許可は承認し直していません（別の操作と重なったなどの理由で止めました）。必要な許可を、あらためて設定してください。
              </p>
            {:else}
              <p class="warning" role="alert">
                許可は取り消しました。残す許可の承認し直しは、この画面の外で片付いたため、結果をここでは確かめられません。いまの許可を一覧で確かめてください。
              </p>
            {/if}
            {#if listFailed && narrowing.phase !== "narrowing"}
              <p class="muted small" data-testid="list-unconfirmed">
                いまの一覧を取得できなかったため、下の許可の表示は古いかもしれません（確かめられていません）。
              </p>
            {/if}
          </div>
        {/if}
        {#if stopped.has(row.client)}
          <p class="error" role="alert">{stopped.get(row.client)}</p>
        {/if}

        {#if editing?.client === row.client && editing.kind === "unblock"}
          {#if shared}
            <TemplateChoice requested={null} showClaims={false} bind:template />
            <div class="actions">
              <button type="button" disabled={busy} onclick={unblockShared}>
                解除して承認する
              </button>
              <button type="button" class="secondary" onclick={() => (editing = undefined)}>
                やめる
              </button>
            </div>
          {:else}
            <PermissionEditor
              initial={MINIMAL_PERMISSIONS}
              submitLabel="解除して承認する"
              {busy}
              onsubmit={approve}
              oncancel={() => {
                editing = undefined;
              }}
            />
          {/if}
        {:else if editing?.client === row.client}
          <PermissionEditor
            initial={row.permissions !== undefined && row.permissions.methods.length > 0
              ? row.permissions
              : MINIMAL_PERMISSIONS}
            submitLabel="この権限にする"
            {busy}
            onsubmit={approve}
            oncancel={() => {
              editing = undefined;
            }}
          />
        {:else if confirming?.client === row.client}
          {@const target = confirming}
          <div class="strong" role="group" aria-labelledby={`end-${row.client}`}>
            <p class="hd" id={`end-${row.client}`}>
              <Icon name="unlink" />このアプリを切断しますか？
            </p>
            <p>
              このアプリからの署名の依頼を止め、サーバの記録も切断にします。つなぎ直すには、あらためて承認が必要です。
            </p>
          </div>
          <div class="actions">
            <!-- 確認を開いたときの行を渡す（更新で新しい接続に変わっていても、その接続は切らない）。 -->
            <button type="button" class="danger" disabled={busy} onclick={() => logout(target)}>
              切断する
            </button>
            <button type="button" class="secondary" onclick={() => (confirming = undefined)}>
              やめる
            </button>
          </div>
        {:else}
          <div class="actions">
            {#if row.blocked}
              <button
                type="button"
                disabled={busy}
                onclick={() => {
                  template = "minimal";
                  editing = {
                    client: row.client,
                    kind: "unblock",
                    generation: row.session?.generation ?? 0,
                  };
                }}
              >
                ブロックを解除する
              </button>
            {:else}
              {#if status.id === "connected"}
                <button
                  type="button"
                  class="secondary"
                  aria-expanded={open === row.client}
                  aria-controls={`perm-${row.client}`}
                  disabled={busy}
                  onclick={() => (open = open === row.client ? undefined : row.client)}
                >
                  権限
                </button>
              {/if}
              {#if row.logoutPending || stopped.has(row.client)}
                <button type="button" class="secondary" disabled={busy} onclick={() => logout(row)}>
                  切断を再試行する
                </button>
              {:else if row.session?.state === "known" && status.id !== "logging_out"}
                <button
                  type="button"
                  class="danger"
                  disabled={busy}
                  onclick={() => (confirming = $state.snapshot(row))}
                >
                  切断
                </button>
              {/if}
              {#if status.id !== "connected"}
                <button
                  type="button"
                  class="danger"
                  disabled={busy}
                  onclick={() => restrict(row, "block", "ブロックしました。")}
                >
                  ブロックする
                </button>
              {/if}
            {/if}
          </div>
        {/if}

        {#if open === row.client && status.id === "connected" && editing === undefined && confirming?.client !== row.client}
          <section class="perm-panel" id={`perm-${row.client}`} aria-label="このアプリの権限">
            <h3 class="section">確認なしで署名する種類</h3>
            {#if shared}
              <div class="list switches">
                {#each switches as item (item.kind)}
                  <label class="inline switch-row">
                    <input
                      type="checkbox"
                      role="switch"
                      class="sw"
                      checked={item.on}
                      disabled={busy}
                      onchange={(event) => {
                        // 表示は保存した結果（取り直した一覧）に従う。押した時点では元に戻し、確定後に反映する。
                        const on = event.currentTarget.checked;
                        event.currentTarget.checked = item.on;
                        setKind(row, item.kind, on);
                      }}
                    />
                    <span class="tx">
                      <b>{item.label}</b>
                      <span>{item.on ? "確認なしで署名" : "署名のたびに確認"}</span>
                    </span>
                  </label>
                {/each}
              </div>
            {:else}
              <!-- 版 1 は表示だけ。変えるときは「詳しく設定する」（従来の編集）。 -->
              {@const granted = switches.filter((item) => item.on)}
              <ul class="list" aria-label="確認なしで署名する種類の一覧">
                {#each granted as item (item.kind)}
                  <li><span class="tx"><b>{item.label}</b></span></li>
                {:else}
                  <li><span class="tx"><span>ありません。</span></span></li>
                {/each}
              </ul>
            {/if}
            {#each largeRanges(row) as range (`${range.from}-${range.to}`)}
              <ul class="list" aria-label="旧版の大きな範囲">
                <li>
                  <span class="tx">
                    <b>旧版の範囲 kind {range.from}-{range.to}</b>
                    <span>
                      上に出ていない通常の種類も、ほかに {range.hidden} 種類、確認なしで署名します。
                    </span>
                  </span>
                  {#if shared}
                    <button
                      type="button"
                      class="secondary small"
                      disabled={busy}
                      onclick={() => revokeWholeRange(row, range)}
                    >
                      範囲をまとめて取り消す
                    </button>
                  {/if}
                </li>
              </ul>
            {/each}
            {#if shared}
              <p class="muted small" data-testid="shared-note">{SHARED_KIND_NOTE}</p>
              <p class="muted small">{SHARED_GRANT_NOTE}</p>
              {#if (row.permissionsV2?.legacyKindRanges ?? []).length > 0}
                <p class="notice" data-testid="legacy-ranges">
                  旧版で許可した範囲: kind {formatKindRanges(
                    row.permissionsV2?.legacyKindRanges ?? [],
                  )}。
                  範囲の中の通常の種類は確認なしで署名します。上のスイッチで一つずつ切れます（大きな範囲は、上の「範囲をまとめて取り消す」で取り消せます）。
                </p>
              {/if}
              <h3 class="section">「今後自動」にした個別の許可</h3>
              {@const grants = cryptoGrants(row, userKey)}
              {#if grants.length === 0}
                <p class="muted small">ありません。</p>
              {:else}
                <ul class="list" aria-label="個別の許可の一覧">
                  {#each grants as grant (`${grant.method}:${grant.peer}`)}
                    <li>
                      <span class="ic"><Icon name="key" /></span>
                      <span class="tx">
                        <b>{grant.title}</b>
                        <span class={grant.warning ? "warn-text" : ""}>{grant.note}</span>
                      </span>
                      <button
                        type="button"
                        class="secondary small"
                        disabled={busy}
                        aria-label={`「${grant.title}」を取り消す`}
                        onclick={() => revokeGrant(row, grant)}
                      >
                        取り消す
                      </button>
                    </li>
                  {/each}
                </ul>
              {/if}
            {:else}
              <p class="muted small">
                ここに無い種類は確認なしでは署名しません（従来の方式では拒否します）。メソッドや範囲は「詳しく設定する」で変えられます。
              </p>
              <div class="actions">
                <button
                  type="button"
                  class="secondary"
                  disabled={busy}
                  onclick={() =>
                    (editing = {
                      client: row.client,
                      kind: "reauthorize",
                      generation: row.session?.generation ?? 0,
                      row: $state.snapshot(row),
                    })}
                >
                  詳しく設定する
                </button>
              </div>
            {/if}
            <div class="actions">
              <button
                type="button"
                class="secondary"
                disabled={busy}
                onclick={() => restrict(row, "revoke", "権限を取り消しました。")}
              >
                すべての許可を取り消す
              </button>
              <button
                type="button"
                class="danger"
                disabled={busy}
                onclick={() => restrict(row, "block", "ブロックしました。")}
              >
                ブロックする
              </button>
            </div>
          </section>
        {/if}
      </li>
    {/snippet}

    <ul class="plain app-list" aria-label="接続アプリの一覧">
      {#each active as row (row.client)}
        {@render appCard(row)}
      {/each}
    </ul>
    {#if ended.length > 0}
      <details class="ended-apps">
        <summary>終了した接続（{ended.length}）</summary>
        <p class="muted small">
          ログアウト済みなど、いまは署名を頼めない接続です。ログアウト済みの記録は、30
          日を過ぎるとサーバが自動で整理します。
        </p>
        <ul class="plain app-list" aria-label="終了した接続の一覧">
          {#each ended as row (row.client)}
            {@render appCard(row)}
          {/each}
        </ul>
      </details>
    {/if}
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

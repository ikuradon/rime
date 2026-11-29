<script lang="ts">
  // oxlint-disable import/max-dependencies -- 確認ページの配線の入口。判断・表示の部品の import がある
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { parseConfirmQuery } from "../../lib/ui/confirm-contract.ts";
  import { ConfirmController, type ConfirmState, type OutcomeState } from "../../lib/ui/confirm.ts";
  import { openApprovalMailbox } from "../../lib/ui/confirm-mailbox.ts";
  import { app } from "../../lib/ui/app.svelte.ts";
  import Countdown from "../../lib/ui/components/Countdown.svelte";
  import SharedConfirmation from "../../lib/ui/components/SharedConfirmation.svelte";
  import PermissionEditor from "../../lib/ui/components/PermissionEditor.svelte";
  import {
    describeRequested,
    MINIMAL_PERMISSIONS,
    parseRequestedPermissions,
  } from "../../lib/ui/permissions.ts";

  const query = $derived(parseConfirmQuery(page.url.searchParams));
  const hasOtherDevice = $derived(
    app.list?.account_id === query?.accountId &&
      app.list?.devices.some(
        (device) =>
          device.kind === "browser" &&
          device.state === "active" &&
          device.device_key !== app.account?.key.publicKey,
      ) === true,
  );

  let view = $state<ConfirmState>({ phase: "waiting" });
  // 補正した API の時刻と、ジョブの締め切り（URL の deadline）で残り時間を出す（壁時計は使わない）。
  let now = $state(0);
  let deadline = $state(0);
  let controller: ConfirmController | undefined;

  const left = $derived(Math.max(0, deadline - now));

  $effect(() => {
    const account = app.account;
    const target = query;
    if (
      app.phase !== "ready" ||
      account === undefined ||
      account.api.protocol === 2 ||
      target === null ||
      account.accountId !== target.accountId
    )
      return;
    now = account.api.now();
    deadline = target.deadline;
    view = { phase: "waiting" };
    const opened = new ConfirmController(
      target,
      {
        channel: openApprovalMailbox(account.rt.db, target),
        now: () => account.api.now(),
        // ページがジョブについてサーバに送るのは、状態を見る outcome の照会だけ（手順は SW だけが送る）。
        outcome: async () => {
          const reply = await account.api.request<{ state: OutcomeState }>(
            "GET",
            `/v1/jobs/${target.jobId}/outcome`,
          );
          return reply.state;
        },
      },
      (next) => {
        view = next;
      },
    );
    controller = opened;
    opened.start();
    return () => {
      opened.stop();
      controller = undefined;
    };
  });

  onMount(() => {
    const timer = setInterval(() => {
      now = app.account?.api.now() ?? now;
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  });

  function allow(permissions: typeof MINIMAL_PERMISSIONS): void {
    controller?.decide({ kind: "allow", permissions });
  }
</script>

<svelte:head>
  <title>署名の確認 | Rime</title>
  <meta name="referrer" content="no-referrer" />
</svelte:head>

<main>
  {#if app.account?.api.protocol !== 2}
    <h1>つなぐ許可の確認</h1>
  {/if}
  {#if query !== null && app.phase === "ready" && app.account?.api.protocol === 2 && app.account.accountId === query.accountId}
    {#key query.jobId}
      <SharedConfirmation account={app.account} job={query.jobId} />
    {/key}
  {:else if query === null}
    <p class="error" role="alert">
      確認のリンクが正しくありません。通知からもう一度開いてください。
    </p>
  {:else if app.phase === "loading"}
    <p role="status">読み込んでいます…</p>
  {:else if app.phase !== "ready" || app.account?.accountId !== query.accountId}
    <p class="notice">この端末は登録されていないか、失効しています。</p>
    <a class="button" href={resolve("/")}>ホームへ</a>
  {:else if view.phase === "waiting"}
    <Countdown remaining={left} />
    <p role="status">この端末で確認が始まるのを待っています。</p>
    <p class="muted">確認のやり直しには最大 30 秒ほどかかることがあります。</p>
    {#if hasOtherDevice}
      <p>ほかの端末が先に確認している場合は、その端末の通知を確かめてください。</p>
    {/if}
  {:else if view.phase === "ready" || view.phase === "submitted" || view.phase === "accepted"}
    {@const request = view.request}
    <Countdown remaining={left} />
    {#if view.phase === "ready" && view.again}
      <p class="warning" role="status">
        端末が確認をやり直しました。もう一度、内容を確かめて判断してください。
      </p>
    {/if}
    {#if request !== undefined}
      <section class="card">
        <h2>クライアントが接続を求めています</h2>
        <p>
          名前: <strong>{request.request.metadata?.name ?? "（名前なし）"}</strong>
        </p>
        {#if request.request.metadata?.url}
          <p class="muted">サイト: {request.request.metadata.url}</p>
        {/if}
        <p class="muted">クライアントの鍵:</p>
        <p class="keybox">{request.client}</p>
        <p>
          クライアントが求めている内容:
          <strong>
            {describeRequested(parseRequestedPermissions(request.request.requestedPermissions))}
          </strong>
        </p>
        <p class="muted">
          求めている内容は自己申告です。許可は、下で選んだものだけになります（初めは公開鍵を教えることだけ）。
        </p>
        <p class="muted">
          名前やサイトはクライアントが自分で名乗った値で、確かめられていません。心当たりがなければ拒否してください。
        </p>
      </section>
    {/if}
    {#if view.phase === "submitted"}
      <p role="status">判断を送っています…</p>
    {:else if view.phase === "accepted"}
      <p role="status">
        受け付けました。端末が処理を終えるまでお待ちください（処理の途中で確認し直しになることがあります）…
      </p>
    {:else if left > 0}
      {#key view.attempt}
        <PermissionEditor initial={MINIMAL_PERMISSIONS} submitLabel="承認する" onsubmit={allow} />
        <div class="actions">
          <button type="button" class="danger" onclick={() => controller?.decide({ kind: "deny" })}>
            拒否する
          </button>
        </div>
      {/key}
    {/if}
  {:else if view.phase === "done"}
    <p class="success" role="status">完了しました。クライアントに応答しました。</p>
    <a class="button" href={resolve("/")}>ホームへ</a>
  {:else}
    <p class="warning" role="status">
      この確認の受付は終わりました（時間切れか、別の端末が先に処理しました）。
    </p>
    <a class="button" href={resolve("/")}>ホームへ</a>
  {/if}
  <p class="muted"><a href={resolve("/diagnostics")}>通知の診断</a></p>
</main>

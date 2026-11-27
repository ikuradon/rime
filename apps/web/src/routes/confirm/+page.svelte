<script lang="ts">
  import { onMount } from "svelte";
  import { page } from "$app/state";
  import { resolve } from "$app/paths";
  import { parseConfirmQuery } from "../../lib/ui/confirm-contract.ts";
  import {
    ConfirmController,
    openApprovalChannel,
    type ConfirmState,
  } from "../../lib/ui/confirm.ts";
  import { app } from "../../lib/ui/app.svelte.ts";
  import PermissionEditor from "../../lib/ui/components/PermissionEditor.svelte";
  import {
    describeRequested,
    MINIMAL_PERMISSIONS,
    parseRequestedPermissions,
  } from "../../lib/ui/permissions.ts";
  import { gatedAccount, pageSigner } from "../../lib/ui/signer.ts";
  import type { Permissions } from "../../lib/policy/index.ts";

  const query = $derived(parseConfirmQuery(page.url.searchParams));

  let view = $state<ConfirmState>({ phase: "looking" });
  // API の時刻と、署名器から得た締め切りで残り時間を出す（壁時計は使わない）。
  let now = $state(0);
  let deadline = $state(0);
  let controller: ConfirmController | undefined;
  let started = false;

  const left = $derived(Math.max(0, deadline - now));
  const reasons = {
    expired: "この確認の受付は終わりました（時間切れか、別の端末が先に処理しました）。",
    unknown: "この要求は見つかりません。すでに処理されたか、期限が切れています。",
    decided: "この要求はすでに判断されています。",
    failed: "この確認を続けられませんでした。クライアント側でもう一度つなぎ直してください。",
  } as const;

  function start(): void {
    const account = app.account;
    if (started || account === undefined || query === null) return;
    started = true;
    now = account.api.now();
    deadline = query.deadline;
    controller = new ConfirmController(
      query,
      {
        channel: openApprovalChannel(),
        locks: navigator.locks,
        now: () => account.api.now(),
        takeOver: async (approve, cancel) => {
          const result = await pageSigner(gatedAccount(account, cancel), approve).handlePush({
            type: "job",
            job_id: query.jobId,
            account_id: query.accountId,
            deadline: query.deadline,
          });
          return result.kind;
        },
      },
      (next) => {
        view = next;
        deadline = controller?.effectiveDeadline ?? deadline;
      },
    );
    void controller.start();
  }

  $effect(() => {
    if (app.phase === "ready") start();
  });

  onMount(() => {
    const timer = setInterval(() => {
      now = app.account?.api.now() ?? now;
    }, 1000);
    return () => {
      clearInterval(timer);
      controller?.stop();
    };
  });

  function allow(permissions: Permissions): void {
    controller?.decide({ kind: "allow", permissions });
  }
</script>

<svelte:head>
  <title>署名の確認 | Rime</title>
  <meta name="referrer" content="no-referrer" />
</svelte:head>

<main>
  <h1>つなぐ許可の確認</h1>

  {#if query === null}
    <p class="error" role="alert">
      確認のリンクが正しくありません。通知からもう一度開いてください。
    </p>
  {:else if app.phase === "loading"}
    <p role="status">読み込んでいます…</p>
  {:else if app.phase !== "ready"}
    <p class="notice">この端末は登録されていないか、失効しています。</p>
    <a class="button" href={resolve("/")}>ホームへ</a>
  {:else if view.phase === "looking"}
    <p role="status">要求を探しています…</p>
  {:else if view.phase === "ready" || view.phase === "sending"}
    {@const request = view.request}
    <p class="muted" role="timer">あと {left} 秒で受付が終わります。</p>
    <section class="card">
      <h2>クライアントが接続を求めています</h2>
      <p>
        名前: <strong>{request.request.metadata?.name ?? "（名前なし）"}</strong>
      </p>
      {#if request.request.metadata?.url}
        <p class="muted">サイト: {request.request.metadata.url}</p>
      {/if}
      <p class="muted">クライアントの鍵:</p>
      <p class="mono">{request.client}</p>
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
    {#if view.phase === "sending"}
      <p role="status">判断を送っています…</p>
    {:else}
      <PermissionEditor initial={MINIMAL_PERMISSIONS} submitLabel="承認する" onsubmit={allow} />
      <div class="actions">
        <button type="button" class="danger" onclick={() => controller?.decide({ kind: "deny" })}>
          拒否する
        </button>
      </div>
    {/if}
  {:else if view.phase === "done"}
    <p class="success" role="status">
      {view.decision === "finished"
        ? "判断を受け付けました。クライアントに応答します。"
        : "完了しました。"}
    </p>
    <a class="button" href={resolve("/")}>ホームへ</a>
  {:else}
    <p class="warning" role="status">{reasons[view.reason]}</p>
    <a class="button" href={resolve("/")}>ホームへ</a>
  {/if}
</main>

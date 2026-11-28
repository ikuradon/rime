<script lang="ts">
  import { resolve } from "$app/paths";
  import {
    approvalOutcome,
    currentForm,
    listenForSharedChanges,
    signatureExpired,
    wakeApproval,
  } from "../shared-navigation.ts";
  import { SharedMailbox, type SharedApprovalRow } from "../../worker/shared-mailbox.ts";
  import {
    requestExpiredNotice,
    validSelection,
    type SharedSelection,
  } from "../../signer/shared-proposal.ts";
  import {
    expandTemplate,
    parsePermissionClaims,
    type PermissionTemplate,
  } from "../../signer/templates.ts";
  import { METHOD_LABELS } from "../permissions.ts";
  import type { Account } from "../account-flow.ts";

  const templates = [
    { id: "minimal", label: "最小" },
    { id: "basic", label: "基本" },
    { id: "broad", label: "広め" },
  ] as const satisfies readonly { id: PermissionTemplate; label: string }[];

  let { account, job }: { account: Account; job: string } = $props();
  let row = $state<SharedApprovalRow>();
  const claims = $derived(parsePermissionClaims(row?.display.requestedPermissions ?? null));
  let phase = $state<
    "waiting" | "completed" | "signature_expired" | "expired_with_response" | "closed"
  >("waiting");
  let peerWarningAccepted = $state(false);
  let submitting = $state(false);
  let failure = $state(false);
  let now = $state(0);
  const deadline = $derived(row?.deadline);
  const remaining = $derived(deadline === undefined ? 0 : Math.max(0, deadline - now));

  $effect(() => {
    if (deadline === undefined) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") now = account.api.now();
    }, 1000);
    return () => clearInterval(timer);
  });

  // oxlint-disable-next-line eslint/max-lines-per-function -- one lifecycle owns the listeners, polling and cancellation
  $effect(() => {
    const ids = { account: account.accountId, device: account.key.publicKey, job };
    const mailbox = new SharedMailbox(account.rt.db);
    const signal = new AbortController();
    let running = false;
    let delay = 5000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh(): Promise<void> {
      clearTimeout(timer);
      if (running || signal.signal.aborted || document.visibilityState !== "visible") return;
      running = true;
      try {
        const outcome = await approvalOutcome(account, ids.job);
        const saved = await mailbox.read(ids, signal.signal);
        signal.signal.throwIfAborted();
        if (
          outcome.state === "completed" ||
          outcome.state === "expired_with_response" ||
          outcome.state === "closed"
        ) {
          row = undefined;
          const expired = await signatureExpired(account, outcome);
          signal.signal.throwIfAborted();
          phase = expired ? "signature_expired" : outcome.state;
          return;
        }
        const current =
          saved !== undefined && currentForm(saved, outcome, account.api.now()) ? saved : undefined;
        if (current?.fence !== row?.fence) peerWarningAccepted = false;
        now = account.api.now();
        row = current;
        delay = 5000;
      } catch {
        delay = Math.min(delay + 5000, 15000);
        if (!signal.signal.aborted) row = undefined;
      } finally {
        running = false;
        if (!signal.signal.aborted && phase === "waiting" && document.visibilityState === "visible")
          timer = setTimeout(() => {
            void refresh();
          }, delay);
      }
    }
    const wake = () => {
      now = account.api.now();
      void refresh();
    };
    const stopChanges = listenForSharedChanges(account, wake, ids.job);
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("pageshow", wake);
    wake();
    return () => {
      signal.abort();
      clearTimeout(timer);
      stopChanges();
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("pageshow", wake);
    };
  });

  async function submit(selection: SharedSelection): Promise<void> {
    const form = row;
    if (form?.phase !== "ready" || submitting) return;
    failure = false;
    submitting = true;
    try {
      const observed = await approvalOutcome(account, job);
      if (!currentForm(form, observed, account.api.now())) return;
      const mailbox = new SharedMailbox(account.rt.db);
      if (await mailbox.submit(form, selection, account.api.now(), AbortSignal.timeout(2000))) {
        row = { ...form, phase: "submitted" };
        await wakeApproval({ type: "approval.resume", account: form.account, job });
      }
    } catch {
      failure = true;
    } finally {
      submitting = false;
    }
  }

  const always = $derived<SharedSelection>({
    action: "always",
    ...(peerWarningAccepted ? { peerWarningAccepted: true } : {}),
  });
</script>

<h1>要求の確認</h1>
{#if phase === "completed"}
  <p role="status">処理済み</p>
{:else if phase === "signature_expired"}
  <p role="status">{requestExpiredNotice}</p>
{:else if phase === "expired_with_response"}
  <p role="status">承認期限切れ</p>
  <p>依頼元のアプリから送り直してください。</p>
{:else if phase === "closed"}
  <p role="status">終了しました</p>
{:else if row === undefined}
  <p role="status">要求の状態を確認しています。</p>
{:else}
  <section class="card">
    <p>クライアントの鍵</p>
    <p class="mono">{row.client}</p>
    <p>{row.display.method}{row.display.summary ? ` · ${row.display.summary}` : ""}</p>
    {#if row.display.peer}
      <p>
        {row.display.recipient === "self"
          ? "自分宛て"
          : row.display.method === "nip44_encrypt"
            ? "DM の暗号化"
            : "他人宛て"}
      </p>
      <p>相手の鍵</p>
      <p class="mono">{row.display.peer}</p>
    {/if}
  </section>
  {#if remaining > 0}
    <p class="muted" role="timer">あと {remaining} 秒で受付が終わります。</p>
  {/if}
  {#if remaining === 0 && row.phase === "ready"}
    <p role="status">受付期限を過ぎました。要求の状態を確認しています。</p>
  {:else if row.phase === "submitted"}
    <p role="status">判断を保存しました。共有の確認を待っています。</p>
  {:else if row.phase === "accepted"}
    <p role="status">{row.other ? "別の端末で受け付けました。" : "判断を受け付けました。"}</p>
  {:else if row.display.method === "connect"}
    <p>アプリが求めた操作</p>
    {#if !claims.declared}
      <p>申告なし</p>
    {:else if claims.signKinds.length === 0 && claims.crypto.length === 0}
      <p>認識できる申告なし</p>
    {:else}
      {#if claims.signKinds.length > 0}<p>署名 kind {claims.signKinds.join("、")}</p>{/if}
      {#each claims.crypto as method (method)}
        <p>{METHOD_LABELS[method]}（初回確認）</p>
      {/each}
    {/if}
    {#each templates as template (template.id)}
      {@const kinds = expandTemplate(
        template.id,
        row.display.requestedPermissions ?? null,
      ).signKinds}
      <button
        type="button"
        disabled={submitting}
        onclick={() => submit({ action: "once", template: template.id })}
      >
        つなぐ（{template.label} · {kinds.length === 0
          ? "自動許可する kind なし"
          : `自動許可 kind ${kinds.join("、")}`}）
      </button>
    {/each}
  {:else}
    <button type="button" disabled={submitting} onclick={() => submit({ action: "once" })}>
      今回だけ
    </button>
    {#if row.display.recipient === "other"}
      <label>
        <input type="checkbox" bind:checked={peerWarningAccepted} />
        この相手との内容がアプリに渡り得ることを確認しました。
      </label>
    {:else if row.display.recipient === "self" && row.display.method.endsWith("_decrypt")}
      <p>今後自動を選ぶと、このアプリに他の自分宛てのデータも渡り得ます。</p>
    {/if}
    {#if validSelection(row.display, always)}
      <button type="button" disabled={submitting} onclick={() => submit(always)}>今後自動</button>
    {/if}
  {/if}
  {#if row.phase === "ready" && remaining > 0}
    <button
      type="button"
      class="danger"
      disabled={submitting}
      onclick={() => submit({ action: "deny" })}
    >
      拒否
    </button>
  {:else if row.phase !== "ready"}
    <p>処理が完了していない場合は、期限までにいずれかの端末で Rime を開いてください。</p>
  {/if}
  <p>依頼元が先に時間切れになった場合、承認後に依頼元で同じ操作を送り直してください。</p>
{/if}
{#if failure}
  <p class="error" role="alert">判断を保存できませんでした。もう一度お試しください。</p>
{/if}
<a href={resolve("/")}>ホームへ</a>

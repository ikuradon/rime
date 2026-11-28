<script lang="ts">
  import { resolve } from "$app/paths";
  import {
    approvalOutcome,
    currentForm,
    fromApprovalWorker,
    wakeApproval,
  } from "../shared-navigation.ts";
  import { SharedMailbox, type SharedApprovalRow } from "../../worker/shared-mailbox.ts";
  import { validSelection, type SharedSelection } from "../../signer/shared-proposal.ts";
  import type { Account } from "../account-flow.ts";

  let { account, job }: { account: Account; job: string } = $props();
  let row = $state<SharedApprovalRow>();
  let phase = $state<"waiting" | "completed" | "expired_with_response" | "closed">("waiting");
  let peerWarningAccepted = $state(false);
  let submitting = $state(false);
  let failure = $state(false);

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
          phase = outcome.state;
          return;
        }
        const current =
          saved !== undefined && currentForm(saved, outcome, account.api.now()) ? saved : undefined;
        if (current?.fence !== row?.fence) peerWarningAccepted = false;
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
    const changed = (event: MessageEvent<unknown>) => {
      void fromApprovalWorker(event, ids.account)
        .then((valid) => {
          return valid ? refresh() : undefined;
        })
        .catch(() => {});
    };
    const wake = () => {
      void refresh();
    };
    navigator.serviceWorker?.addEventListener("message", changed);
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("pageshow", wake);
    wake();
    return () => {
      signal.abort();
      clearTimeout(timer);
      navigator.serviceWorker?.removeEventListener("message", changed);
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
{:else if phase === "expired_with_response"}
  <p role="status">承認期限切れ</p>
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
      <p>相手の鍵</p>
      <p class="mono">{row.display.peer}</p>
    {/if}
  </section>
  {#if row.phase === "submitted"}
    <p role="status">判断を保存しました。共有の確認を待っています。</p>
  {:else if row.phase === "accepted"}
    <p role="status">{row.other ? "別の端末で受け付けました。" : "判断を受け付けました。"}</p>
  {:else if row.display.method === "connect"}
    <button
      type="button"
      disabled={submitting}
      onclick={() => submit({ action: "once", template: "minimal" })}
    >
      つなぐ（このアプリの依頼はすべて毎回確認）
    </button>
  {:else}
    <button type="button" disabled={submitting} onclick={() => submit({ action: "once" })}>
      今回だけ
    </button>
    {#if row.display.recipient === "other"}
      <label>
        <input type="checkbox" bind:checked={peerWarningAccepted} />
        この相手との内容がアプリに渡り得ることを確認しました。
      </label>
    {/if}
    {#if validSelection(row.display, always)}
      <button type="button" disabled={submitting} onclick={() => submit(always)}>今後自動</button>
    {/if}
  {/if}
  {#if row.phase === "ready"}
    <button
      type="button"
      class="danger"
      disabled={submitting}
      onclick={() => submit({ action: "deny" })}
    >
      拒否
    </button>
  {:else}
    <p>処理が完了していない場合は、期限までにいずれかの端末で Rime を開いてください。</p>
  {/if}
  <p>依頼元が先に時間切れになった場合、承認後に依頼元で同じ操作を送り直してください。</p>
{/if}
{#if failure}
  <p class="error" role="alert">判断を保存できませんでした。もう一度お試しください。</p>
{/if}
<a href={resolve("/")}>ホームへ</a>

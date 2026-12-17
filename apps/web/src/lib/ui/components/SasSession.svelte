<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import type { SasView } from "../../pairing/sas-driver.ts";
  import { SasEnded, type SasControls, type SasUi } from "../sas-flow.ts";
  import { describeError } from "../messages.ts";
  import { REGISTRATION_BUSY_TEXT } from "../registration-busy.ts";
  import { RegistrationBusy, SasStartRejected } from "../../storage/index.ts";
  import { QrRetainedClosed } from "../../account/qr-pin.ts";
  import SasComparison from "./SasComparison.svelte";

  let {
    role,
    page,
    run,
    close,
  }: {
    role: "d1" | "d2";
    page: AbortSignal;
    run(ui: SasUi, signal: AbortSignal): Promise<void>;
    close(): void;
  } = $props();

  let view = $state.raw<SasView>();
  let error = $state("");
  let pending = $state(true);
  let remaining = $state(0);
  const local = new AbortController();
  let controls: SasControls | undefined;

  onDestroy(() => local.abort());

  function refresh(): void {
    remaining = Math.ceil((controls?.remainingMs() ?? 0) / 1000);
  }

  function failure(cause: unknown): string {
    if (local.signal.aborted) return "この端末で追加の待機を中止しました。";
    if (cause instanceof SasEnded) return "";
    if (cause instanceof RegistrationBusy) return REGISTRATION_BUSY_TEXT;
    if (cause instanceof QrRetainedClosed)
      return "保持していた登録の終了を確認しました。新しい照合を始めてください。";
    if (cause instanceof Error && cause.message === "recovery_lock_unavailable")
      return "このブラウザでは端末を安全に追加するための機能が利用できません。";
    if (cause instanceof SasStartRejected) {
      const minutes = Math.ceil((cause.retryAfterMs ?? 0) / 60_000);
      const messages = {
        budget: "このブラウザでの照合は 24 時間に 3 回までです。時間をおいてお試しください。",
        used: "使用済みの照合コードです。新しい端末でコードを作り直してください。",
        clock: "試行の記録より端末の時計が戻っています。日時を確認してください。",
        mailboxes: `この端末に最近の照合コードの作成を試みた記録が 2 件以上あります。約 ${minutes} 分待ってから照合コードを作るか、照合画面を閉じて QR の招待コードで追加してください。`,
      };
      return messages[cause.reason];
    }
    if (cause instanceof DOMException && ["AbortError", "TimeoutError"].includes(cause.name))
      return "追加の結果を確認できませんでした。新しい照合コードでやり直してください。";
    return describeError(cause);
  }

  onMount(() => {
    const signal = AbortSignal.any([page, local.signal]);
    const timer = setInterval(refresh, 1000);
    void run(
      {
        onView(current) {
          if (!signal.aborted) view = current;
        },
        onControls(current) {
          controls = current;
          refresh();
        },
      },
      signal,
    )
      .catch((cause: unknown) => {
        if (!page.aborted) error = failure(cause);
      })
      .finally(() => {
        clearInterval(timer);
        pending = false;
      });
    return () => clearInterval(timer);
  });

  function match(): void {
    void controls?.confirm().catch(() => local.abort());
  }

  function cancel(): void {
    if (controls !== undefined && view?.phase !== "verified") controls.reject();
    else local.abort();
  }
</script>

{#if view && (pending || view.phase === "aborted")}
  <SasComparison
    {role}
    {view}
    remainingSeconds={remaining}
    onMatch={match}
    onDifferent={() => controls?.reject()}
    onCancel={cancel}
  />
{:else if pending}
  <p role="status">照合の準備中です。</p>
  <button type="button" class="secondary" onclick={() => local.abort()}>中止する</button>
{/if}
{#if error}<p class="error" role="alert">{error}</p>{/if}
{#if !pending}
  <button type="button" class="secondary" onclick={close}>照合画面を閉じる</button>
{/if}

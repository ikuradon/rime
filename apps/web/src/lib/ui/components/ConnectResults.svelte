<script lang="ts">
  // 接続の結果（docs/ui-sheets.md 4.1・4.2 の接続の行）。シートが開いている間はシートの中に、閉じたらページ（ホーム・
  // 接続アプリの一覧の上）に、同じものを一か所だけ出す。文は今の `/connect` の画面の文のまま。
  import { resolve } from "$app/paths";
  import { shortKey } from "../client-meta.ts";
  import type { ConnectFlow } from "../connect-flow.svelte.ts";

  let {
    flow,
    onOpen,
    onList,
  }: {
    flow: ConnectFlow;
    /** ページに出すとき: 接続のシートを開く。シートの中では渡さない。 */
    onOpen?: () => void;
    /**
     * 「接続一覧」を押したとき、一覧へ移る代わりにすること（接続アプリの一覧の上のシートを閉じる。同じ一覧へ移ると、
     * シートの項目が履歴に残るため。差し戻し 1 の F3）。
     */
    onList?: () => void;
  } = $props();

  function toList(event: MouseEvent): void {
    if (onList === undefined) return;
    event.preventDefault();
    onList();
  }

  const onPage = $derived(onOpen !== undefined);
  const shown = $derived(
    flow.sending ||
      (onPage && flow.outcome !== undefined) ||
      (flow.shared && flow.shownResults.length > 0),
  );
</script>

{#if shown}
  <div data-testid={onPage ? "connect-results" : undefined}>
    {#if flow.sending}
      <p class="notice" role="status">接続を送っています…</p>
    {/if}
    {#if onPage && flow.outcome !== undefined}
      <p class={flow.outcome.tone} role={flow.outcome.tone === "error" ? "alert" : "status"}>
        {flow.outcome.text}
      </p>
    {/if}
    {#if flow.shared}
      {#each flow.shownResults as [client, result] (client)}
        <div class="notice" role="status">
          <strong>{shortKey(client)}</strong>
          {#if onPage && (result.kind === "busy" || result.kind === "checking" || result.kind === "needs_input")}
            <!-- シートを閉じたページは照会しない（F4）。未確定の結果を今の事実として言わず、予約が使えるとも言わない
                 （期限を過ぎていることがある。L73。差し戻し 2 の F5）。busy は照会できなかっただけで、完了の後にも
                 来るので、未完了とも完了とも言い切らない（差し戻し 3）。今の状態はシートを開くと照会する。 -->
            <p>
              接続が終わったかは、まだ確かめられていません。「開く」で今の状態を確かめられます。
            </p>
          {:else if result.kind === "busy" || result.kind === "checking"}
            <p>接続の結果を確認中です。</p>
          {:else if result.kind === "needs_input"}
            <p>元のコードをもう一度入力すると、保存した予約を使って接続を続けられます。</p>
          {:else if result.kind === "unknown"}
            <p>
              接続の結果を確認できません。<a href={resolve("/clients")} onclick={toList}>
                接続一覧
              </a>で状態を確認できます。
            </p>
            {#if !onPage}
              <button
                type="button"
                class="secondary"
                disabled={flow.busy}
                onclick={() => {
                  void flow.check(client, true);
                }}
              >
                結果をもう一度確認
              </button>
            {/if}
          {:else if result.kind === "released"}
            {#if result.reason === "relays"}
              <p>
                接続できませんでした。クライアントのコードに書かれた Relay
                のどれも、このサーバーから使えません。 クライアントで別の
                Relay（インターネットに公開された wss://
                のもの）を選び、新しいコードで試してください。
              </p>
              <p>解決しないときは、サーバーの管理者に確認してください。</p>
            {:else}
              <p>この接続の試行は終了しました。</p>
            {/if}
          {:else if result.kind === "completed"}
            <p>接続の応答を確認しました。クライアントの画面で確かめてください。</p>
          {/if}
        </div>
      {/each}
    {/if}
    {#if onOpen !== undefined}
      <div class="actions">
        <button type="button" class="secondary small" onclick={onOpen}>開く</button>
      </div>
    {/if}
  </div>
{/if}

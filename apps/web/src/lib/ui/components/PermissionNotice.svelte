<script lang="ts">
  // 権限ログを確かめられないときの帯。鍵がまだ届いていないだけ（`no_epoch_keys`。追加された直後の端末は、追加した端末が
  // 新しい鍵世代を公開するまで読めない）なら、失敗とは言わずに待ち、自分で確かめ直す。キットで復旧したブラウザは
  // 自分で公開するので、同じ理由でも待つ相手がいない: 今までどおり警告する（最初の端末は空の状態から始まり、この理由に
  // ならない）。
  import { getRecoveryState } from "../../storage/index.ts";
  import { app } from "../app.svelte.ts";
  import { formatLogBasis } from "../../sync/log-basis.ts";
  import { openedAgainInVain } from "../opened-again.ts";
  import { ignore, sleep } from "../time.ts";

  /** 届くのを待つ間の確かめ直し。この回数の後は、ふだんの一覧の読み直し（30 秒おき。`app.svelte.ts`）に任せる。 */
  const RETRY_MS = 3000;
  const RETRIES = 40;

  const diagnostic = $derived(app.phase === "ready" ? app.permissionDiagnostic : undefined);
  /**
   * ほかの端末に追加された端末だと確かめた（この端末鍵の復旧の印が無い）。読めないうちは、警告のままにする。印は直に読む:
   * 公開に失敗した復旧は予約が残り、`recoveryFollowup` は追加された端末と同じ `undefined` を返す。
   */
  let added = $state(false);
  const waiting = $derived(added && diagnostic?.reason === "no_epoch_keys");

  const mismatch = $derived(diagnostic?.reason === "rules_mismatch");
  const stale = $derived(mismatch || diagnostic?.reason === "protocol_mismatch");
  /** 開き直しても、規則の違いが残っている（t542）。文は `describeError` が同じ印で選ぶ。 */
  const inVain = $derived(mismatch && openedAgainInVain());

  $effect(() => {
    const account = app.account;
    added = false;
    if (account === undefined) return;
    void (async () => {
      const { db, origin } = account.rt;
      const recovered = await getRecoveryState<{ deviceKey: string }>(db, {
        kind: "recovery-browser",
        origin,
      });
      if (app.account === account) added = recovered?.deviceKey !== account.key.publicKey;
    })().catch(ignore);
  });

  async function retry(signal: AbortSignal): Promise<void> {
    /* oxlint-disable eslint/no-await-in-loop -- One check at a time. */
    for (let left = RETRIES; left > 0; left -= 1) {
      await sleep(RETRY_MS, signal);
      if (signal.aborted) return;
      if (document.visibilityState === "visible") await app.refreshDevices().catch(ignore);
    }
    /* oxlint-enable eslint/no-await-in-loop */
  }

  $effect(() => {
    if (!waiting) return;
    const life = new AbortController();
    void retry(life.signal).catch(ignore);
    return () => {
      life.abort();
    };
  });
</script>

{#snippet reload()}
  <button type="button" onclick={() => location.reload()}>読み込み直す</button>
{/snippet}

{#if diagnostic !== undefined}
  <section class="notice">
    {#if waiting}
      <p role="status">
        この端末にアプリの許可が届くのを待っています。届くまで、この端末では署名できません。届かないときは、この端末を追加した端末で
        Rime を開いてください。
      </p>
    {:else}
      <p role="alert">{app.permissionFailure}</p>
    {/if}
    {#if stale && !inVain}
      <!-- 古い画面のまま確かめ直しても通らない（t533）。 -->
      {@render reload()}
    {:else}
      <button type="button" onclick={() => void app.refreshDevices().catch(ignore)}>
        もう一度確認する
      </button>
      <!-- 画面のファイルが後から替わることはあるので、開き直す手段は残す（t542）。 -->
      {#if stale}{@render reload()}{/if}
    {/if}
    <details>
      <summary>診断</summary>
      <p>{diagnostic.origin} · API {diagnostic.protocol} · {diagnostic.reason}</p>
      <p>{new Date(diagnostic.at).toLocaleString("ja-JP")}</p>
      {#if diagnostic.verifiedHead}
        <p>別の端末で追加や復旧を試す場合は、次の照合情報を使います。</p>
        <textarea
          readonly
          rows="3"
          aria-label="照合情報"
          value={formatLogBasis({
            accountId: diagnostic.accountId,
            head: diagnostic.verifiedHead,
          })}></textarea>
      {/if}
    </details>
  </section>
{/if}

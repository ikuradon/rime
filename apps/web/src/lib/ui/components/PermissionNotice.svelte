<script lang="ts">
  // 権限ログを確かめられないときの帯。鍵がまだ届いていないだけ（`no_epoch_keys`。追加された直後の端末は、追加した端末が
  // 新しい鍵世代を公開するまで読めない）なら、失敗とは言わずに待ち、自分で確かめ直す。キットで復旧したブラウザは
  // 自分で公開するので、同じ理由でも待つ相手がいない: 今までどおり警告する（最初の端末は空の状態から始まり、この理由に
  // ならない）。
  import { getRecoveryState } from "../../storage/index.ts";
  import { kitOrigin } from "../../account/recovery-runtime.ts";
  import { isAppleHomeScreenApp } from "../../platform/requirements.ts";
  import { app } from "../app.svelte.ts";
  import { formatLogBasis } from "../../sync/log-basis.ts";
  import { openedAgainInVain } from "../opened-again.ts";
  import { ignore, sleep } from "../time.ts";
  import CopyButton from "./CopyButton.svelte";

  /** 届くのを待つ間の確かめ直し。この回数の後は、ふだんの一覧の読み直し（30 秒おき。`app.svelte.ts`）に任せる。 */
  const RETRY_MS = 3000;
  const RETRIES = 40;

  const diagnostic = $derived(app.phase === "ready" ? app.permissionDiagnostic : undefined);
  /**
   * ほかの端末に追加された端末だと確かめた（この端末鍵の復旧の印が無い）。読めないうちは、警告のままにする。印は直に読む:
   * 公開に失敗した復旧は予約が残り、`recoveryFollowup` は追加された端末と同じ `undefined` を返す。
   */
  const waiting = $derived(app.phase === "ready" && app.awaitingPermissions);
  /** 許可を渡せる端末。この端末を追加した端末が失効していたら、その端末を開けとは言わない。 */
  const giver = $derived.by((): "adder" | "other" | "none" => {
    const { account, list } = app;
    const adder = list?.devices.find(({ device_key: key }) => key === account?.identity.senderKey);
    if (list === undefined || adder?.state !== "revoked") return "adder";
    const others = list.devices.some(
      ({ device_key: key, kind, state }) =>
        key !== account?.key.publicKey && kind === "browser" && state === "active",
    );
    return others ? "other" : "none";
  });

  const elsewhere = isAppleHomeScreenApp(globalThis) ? "Safari で" : "別のブラウザか別の端末で";

  const mismatch = $derived(diagnostic?.reason === "rules_mismatch");
  const stale = $derived(mismatch || diagnostic?.reason === "protocol_mismatch");
  /** 開き直しても、規則の違いが残っている（t542）。文は `describeError` が同じ印で選ぶ。 */
  const inVain = $derived(mismatch && openedAgainInVain());

  $effect(() => {
    const account = app.account;
    app.addedHere = undefined;
    if (account === undefined) return;
    void (async () => {
      const { db, origin } = account.rt;
      const recovered = await getRecoveryState<{ deviceKey: string }>(db, {
        kind: "recovery-browser",
        origin,
      });
      if (app.account === account) app.addedHere = recovered?.deviceKey !== account.key.publicKey;
    })().catch(() => {
      if (app.account === account) app.addedHere = false;
    });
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
        この端末にアプリの許可が届くのを待っています。届くまで、この端末では署名できません。
        {#if giver === "adder"}
          この端末を追加した端末で Rime を開き、届くまで前に出したままにしてください。
        {:else if giver === "other"}
          この端末を追加した端末は失効しています。ほかの有効な端末で Rime
          を開き、届くまで前に出したままにしてください。
        {:else}
          この端末を追加した端末は失効していて、許可を渡せる端末がほかにありません。有効な復旧キットのファイルがあれば、{elsewhere}復旧キットのページを開いて、そこで復旧してください。この
          Rime では復旧できないので、このままにしておいてください。
        {/if}
      </p>
      {#if giver === "none"}
        <!-- リンクにはしない: このブラウザで開くと、復旧は保存済みの端末と競合して失敗する。 -->
        <div>
          <span class="muted">キットのページのアドレス</span>
          <code class="address">{kitOrigin}</code>
          <CopyButton value={kitOrigin} label="アドレスをコピー" />
        </div>
      {/if}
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

<style>
  .address {
    display: block;
    margin: 0.3rem 0 0.5rem;
    overflow-wrap: anywhere;
    user-select: all;
  }
</style>

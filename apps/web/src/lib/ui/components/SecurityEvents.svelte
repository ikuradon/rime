<script lang="ts">
  import type { AuditFeed } from "../audit-feed.ts";
  import { groupRows, isoTime, whenText, type AuditContext } from "../audit-text.ts";
  import { auditRows, type HeldSecurity } from "../audit-view.ts";
  import Icon from "./Icon.svelte";

  let {
    feed,
    held,
    context,
    now,
    failure = "",
    heldFailure = "",
    onRetry,
    retrying = false,
    onRetryFeed,
    retryingFeed = false,
  }: {
    /** サーバのフィード。読めなかったときは undefined（端末が持つ記録だけを出す）。 */
    feed: AuditFeed | undefined;
    held: HeldSecurity;
    context: AuditContext;
    now: number;
    /** フィードを読めなかった理由（利用者向けの文）。 */
    failure?: string;
    /** この端末の記録（暗号化ログ）を読めなかった理由。空なら読めている（照合済みの空を含む）。 */
    heldFailure?: string;
    /** 端末の記録を読み直す。 */
    onRetry?: () => void;
    /** 読み直している間は、ボタンを押せない。 */
    retrying?: boolean;
    onRetryFeed: () => void;
    retryingFeed?: boolean;
  } = $props();

  const rows = $derived(
    auditRows(feed?.entries ?? [], held, { ...context, heldKnown: heldFailure === "" }),
  );
  const groups = $derived(groupRows(rows, now));
</script>

<p class="lead">端末の追加や失効、鍵の取り込みや移管など、アカウントの安全に関わる出来事です。</p>

{#if heldFailure !== ""}
  <p class="warning" role="alert">
    <span class="note-title">この端末の記録を読めませんでした</span>
    {heldFailure}
    サーバの記録の欠落が、この端末にもないとは限りません。
  </p>
  {#if onRetry !== undefined}
    <div class="actions">
      <button type="button" class="secondary" onclick={onRetry} disabled={retrying}>
        端末の記録を読み直す
      </button>
    </div>
  {/if}
{/if}

{#if failure !== ""}
  <p class="warning" role="alert">
    <span class="note-title">サーバの記録を読めませんでした</span>
    {failure}
    {#if rows.length > 0}この端末がすでに持っている記録だけを表示しています。{/if}
  </p>
  <div class="actions">
    <button type="button" class="secondary" onclick={onRetryFeed} disabled={retryingFeed}>
      サーバの記録を読み直す
    </button>
  </div>
  {#if retryingFeed}
    <p role="status">サーバの記録を読み直しています…</p>
  {/if}
{/if}

{#if feed?.partial === true}
  <p class="warning" role="status">
    出来事が多いため、古い側の一部だけを表示しています。新しい出来事は含まれていないことがあります。
  </p>
{/if}

{#each groups as group (group.key)}
  <h2 class="section">{group.label}</h2>
  <ul class="list" aria-label={group.label}>
    {#each group.rows as row (row.id)}
      <li class:gap={row.kind === "gap"} class:danger={row.tone === "danger"}>
        <span class="ic"><Icon name={row.icon} /></span>
        <span class="tx">
          <b>{row.title}</b>
          <span>{row.detail}</span>
        </span>
        <span class="meta">
          {#if row.kind === "gap"}
            <span class="chip warn">欠落</span>
          {:else}
            <span class="chip vio">サーバの記録</span>
            {#if row.mismatch === true}<span class="chip warn">記録が食い違っています</span>{/if}
          {/if}
          {#if row.at !== undefined}
            <time datetime={isoTime(row.at)}>{whenText(row.at, now)}</time>
          {/if}
        </span>
      </li>
    {/each}
  </ul>
{:else}
  {#if failure === "" && heldFailure === ""}
    <section class="card">
      <h2>まだ出来事はありません</h2>
      <p class="muted">端末の追加・失効、nsec の取り込み・移管があると、ここに並びます。</p>
    </section>
  {/if}
{/each}

<p class="notice vio">
  「サーバの記録」は、サーバの状態をもとにした事実です。端末が署名して残す記録（権限の取り消しや接続の切断）は、この一覧にはまだ出ません。
  保持期間（30 日）を過ぎた出来事は、「欠落」としてまとめて表示します。
</p>

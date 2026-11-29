<script lang="ts">
  import { groupLabelFor } from "../history-labels.ts";
  import { shortKey } from "../client-meta.ts";
  import {
    HISTORY_HOURS,
    HISTORY_LABELS,
    type HistoryKind,
    type HistoryView,
  } from "../history-view.ts";
  import { isoTime, whenText } from "../audit-text.ts";
  import type { IconName } from "../icons.ts";
  import Icon from "./Icon.svelte";

  let { view, now }: { view: HistoryView; now: number } = $props();

  type Filter = "all" | "automatic" | "manual" | "denied";
  const FILTERS: readonly { id: Filter; text: string }[] = [
    { id: "all", text: "すべて" },
    { id: "automatic", text: "自動" },
    { id: "manual", text: "確認して許可" },
    { id: "denied", text: "拒否" },
  ];
  let filter = $state<Filter>("all");
  const rows = $derived(view.rows.filter((row) => filter === "all" || row.kind === filter));
  const groups = $derived(groupLabelFor(rows, now));
  const pending = $derived(view.pending.filter((wait) => wait.deadline > now));

  const ICON: Record<HistoryKind, IconName> = {
    automatic: "pulse",
    manual: "check",
    denied: "x",
    replay: "refresh",
    failed: "warn",
    expired: "hourglass",
  };
</script>

{#if pending.length > 0}
  <h2 class="section">承認待ち</h2>
  <ul class="list" aria-label="承認待ち">
    {#each pending as wait (wait.id)}
      <li>
        <span class="ic"><Icon name="hourglass" /></span>
        <span class="tx">
          <b>{wait.what}</b>
          <span class="who">
            <span class="chip warn tiny">未検証</span>
            {#if wait.app.name !== null}<span>『{wait.app.name}』</span>{/if}
            <span class="mono">C {shortKey(wait.app.client)}</span>
          </span>
          <span>まだ結果が出ていません。成功には数えません。</span>
        </span>
        <span class="meta">
          <span class="chip warn">あと {wait.deadline - now} 秒</span>
        </span>
      </li>
    {/each}
  </ul>
{/if}

<div class="filters" role="group" aria-label="絞り込み">
  {#each FILTERS as item (item.id)}
    <button type="button" aria-pressed={filter === item.id} onclick={() => (filter = item.id)}>
      {item.text}
    </button>
  {/each}
</div>

{#each groups as group (group.key)}
  <h2 class="section">{group.label}</h2>
  <ul class="list" aria-label={group.label}>
    {#each group.rows as row (row.id)}
      {@const label = HISTORY_LABELS[row.kind]}
      <li class:danger={row.kind === "denied"}>
        <span class="ic"><Icon name={ICON[row.kind]} /></span>
        <span class="tx">
          <b>{row.what}</b>
          <span class="who">
            <span class="chip warn tiny">未検証</span>
            {#if row.app.name !== null}<span>『{row.app.name}』</span>{/if}
            <span class="mono">C {shortKey(row.app.client)}</span>
          </span>
          <span>{row.note}</span>
        </span>
        <span class="meta">
          <span class={label.tone === "plain" ? "chip" : `chip ${label.tone}`}>{label.text}</span>
          <time datetime={isoTime(row.at)}>{whenText(row.at, now)}</time>
        </span>
      </li>
    {/each}
  </ul>
{:else}
  {#if pending.length === 0}
    <section class="card">
      <h2>まだ記録がありません</h2>
      <p class="muted">
        署名・暗号化・復号の結果が確定すると、ここに並びます。承認待ちは、結果が出るまで成功には数えません。
      </p>
    </section>
  {:else}
    <p class="muted">確定した記録はまだありません。</p>
  {/if}
{/each}

<p class="muted small">
  通知の設定にかかわらず、自動の処理も、すべてここに残ります。メッセージの本文や秘密は残しません。この端末に残すのは、直近
  {HISTORY_HOURS} 時間ぶんです。 申告されたアプリの名前は、確かめられていないので「未検証」と一緒に出しています。
</p>

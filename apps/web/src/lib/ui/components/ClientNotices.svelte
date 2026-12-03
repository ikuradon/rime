<script lang="ts">
  // 接続アプリのページの、操作ごとの通知（2 段の縮小の `narrowing`・前の操作の `earlier-narrowing`・単段の操作）。
  // 今の `clients/+page.svelte` の snippet（narrowingNotice・singleNotice）を、そのまま部品に出した（docs/ui-s6-plan.md
  // 5.1 の UI-S6a）。描く場所（`place`）だけを引数に持つ。UI-S6b からは、そのアプリのシートの中か一覧の上の一か所
  // （1.4 の `placeOf`）。文・`data-testid` は今のまま。
  import {
    cancelText,
    LEGACY_IN_FLIGHT,
    NEWER_COPY,
    NOT_RECORDED,
    REPAIRED,
    REPAIRED_KEPT,
    RESIDUE,
    SAVED,
    STOPPED,
    STUCK,
    UNKNOWN_OUTCOME,
  } from "../client-approval-text.ts";
  import type { PendingApproval } from "../client-pending.ts";
  import { RESUMABLE } from "../client-reapproval.ts";
  import {
    noticeKey,
    type NarrowingEntry,
    type NarrowingPhase,
    type NoticePlace,
  } from "../client-sheets.ts";

  let {
    place,
    client,
    entry,
    single = false,
    testid = "narrowing",
    busy,
    shared,
    listFailed,
    onresume,
    ondiscard,
  }: {
    /** 描く場所。`sheet` はそのアプリのシートの中（鍵を前に置かない）、`list` は一覧の上（短い鍵を前に置く）。 */
    place: NoticePlace;
    client: string;
    entry: NarrowingEntry | undefined;
    /** 単段の操作（kind の ON・block の解除・広げる編集）の通知か。偽なら 2 段の縮小の通知。 */
    single?: boolean;
    /** 2 段の縮小の通知の `data-testid`（今の縮小は `narrowing`、退けた前の操作は `earlier-narrowing`）。 */
    testid?: "narrowing" | "earlier-narrowing";
    busy: boolean;
    /** 共有（API 版 2）か。版 1 では、取り消しの確定と「止まった」に `LEGACY_IN_FLIGHT` を添える。 */
    shared: boolean;
    /** 最後の一覧の取得に失敗した（表示している行は古いかもしれない）。 */
    listFailed: boolean;
    /** 「承認し直しを続ける」「この操作を続ける」「取り消しを続ける」（押した通知のアプリ。送信中の印の対象）。 */
    onresume: (client: string) => void;
    /** 「この記録を片付ける」。 */
    ondiscard: (client: string, op: PendingApproval | undefined) => void;
  } = $props();

  const SAVED_PHASES: ReadonlySet<NarrowingPhase> = RESUMABLE;
</script>

{#snippet narrowingNotice(client: string, withName: boolean, entry: NarrowingEntry | undefined)}
  {@const phase = entry?.phase}
  {@const name = withName ? `${noticeKey(client)} ` : ""}
  <!-- 版 1 では、取り消しの確定と「止まった」に、確定の前に許可した処理が終わりうることを添える（版 2 では出さない）。
       一つの通知に二度は出さない（「止まった」の行に添える）。 -->
  {@const legacy = shared ? "" : LEGACY_IN_FLIGHT}
  <div data-testid={testid} data-phase={phase} data-client={client}>
    {#if phase === "narrowing"}
      <p class="notice" role="status">
        {name}許可の取り消しと、残す許可の承認し直しを進めています。
      </p>
    {:else if phase === "revoked"}
      <p class="success" role="status">
        {name}残す許可は無いので、このアプリの許可を取り消しました。{legacy}
      </p>
    {:else if phase === "reapproved"}
      <p class="success" role="status">
        {name}許可を取り消し、残す許可を承認し直しました。{legacy}
      </p>
    {:else}
      <!-- 1 段目（自分の revoke）は確かめた。2 段目は、この操作について確かめたことだけを言う（L73）。 -->
      <p class="notice" role="status">
        {name}取り消しは確定しました。{phase === "stopped" ? "" : legacy}
      </p>
      {#if phase === "paused" || phase === "unconfirmed"}
        <!-- 許可の今の効力は言わず、一覧（検証済み）の表示に任せる。 -->
        <p class="warning" role="status">
          残す許可の承認し直しは、まだ確定していません{entry?.detail ? `（${entry.detail}）` : ""}。
        </p>
      {:else if phase === "cancelling" || phase === "expired"}
        <p class="warning" role="status">
          {cancelText(entry?.reason ?? (phase === "expired" ? "expired" : "conflict"))}
        </p>
      {:else if phase === "stopped"}
        <p class="warning" role="alert">{STOPPED}{legacy}</p>
      {:else if phase === "not_written"}
        <p class="warning" role="alert">この操作は承認し直しをしていません。</p>
      {:else if phase === "not_recorded"}
        <p class="warning" role="alert">{NOT_RECORDED}</p>
      {:else if phase === "newer"}
        <p class="warning" role="alert">{NEWER_COPY}</p>
      {:else if phase === "repaired"}
        <p class="warning" role="alert">{REPAIRED}</p>
      {:else if phase === "repaired_kept"}
        <p class="warning" role="alert">{REPAIRED_KEPT}</p>
      {:else}
        <p class="warning" role="alert">{UNKNOWN_OUTCOME}</p>
      {/if}
    {/if}
    {#if entry?.residue === true && phase !== "stopped" && phase !== "reapproved"}
      <p class="warning" role="alert" data-testid="residue">{RESIDUE}</p>
    {/if}
    {#if entry?.note !== undefined && phase !== undefined && SAVED_PHASES.has(phase)}
      <p class="warning" role="status" data-testid="unsaved">{entry.note}</p>
    {/if}
    {#if entry?.stuck === true && (phase === "paused" || phase === "unconfirmed")}
      <p class="muted small" data-testid="stuck">{STUCK}</p>
    {/if}
    {#if phase === "paused" || phase === "unconfirmed"}
      <div class="actions">
        <button type="button" disabled={busy} onclick={() => onresume(client)}>
          承認し直しを続ける
        </button>
        {#if entry?.stuck === true}
          <button
            type="button"
            class="secondary"
            disabled={busy}
            onclick={() => ondiscard(client, entry.op)}
          >
            この記録を片付ける
          </button>
        {/if}
      </div>
    {:else if phase === "cancelling" || phase === "expired"}
      <div class="actions">
        <button type="button" disabled={busy} onclick={() => onresume(client)}>
          取り消しを続ける
        </button>
      </div>
    {/if}
    {#if listFailed && phase !== "narrowing"}
      <p class="muted small" data-testid="list-unconfirmed">
        いまの一覧を取得できなかったため、許可の表示は古いかもしれません（確かめられていません）。
      </p>
    {/if}
  </div>
{/snippet}

{#snippet singleNotice(client: string, entry: NarrowingEntry)}
  <!-- 単段の操作（kind の ON・block の解除・広げる編集）の、操作に結び付けた通知。このページのメモリの写しで続け、
       保存にもあると確かめたときだけ、一覧の更新（保存からの再開）でも続くと言う（PR-3、L73）。2 段の縮小の
       取り消し（1 段目）は書いていない。 -->
  {@const phase = entry.phase}
  {@const saving = entry.saved === true ? SAVED : (entry.note ?? "")}
  <div data-testid="earlier-narrowing" data-phase={phase} data-client={client}>
    {#if phase === "paused" || phase === "unconfirmed"}
      <p class="warning" role="status">
        {noticeKey(client)} この操作は、まだ確定していません{entry.detail
          ? `（${entry.detail}）`
          : ""}。{saving}
      </p>
      {#if entry.stuck === true}
        <p class="muted small" data-testid="stuck">{STUCK}</p>
      {/if}
      <div class="actions">
        <button type="button" disabled={busy} onclick={() => onresume(client)}>
          この操作を続ける
        </button>
        {#if entry.stuck === true}
          <button
            type="button"
            class="secondary"
            disabled={busy}
            onclick={() => ondiscard(client, entry.op)}
          >
            この記録を片付ける
          </button>
        {/if}
      </div>
    {:else if phase === "cancelling" || phase === "expired"}
      <p class="warning" role="status">
        {noticeKey(client)}
        {cancelText(entry.reason ?? (phase === "expired" ? "expired" : "conflict"))}{saving}
      </p>
      <div class="actions">
        <button type="button" disabled={busy} onclick={() => onresume(client)}>
          取り消しを続ける
        </button>
      </div>
    {:else if phase === "reapproved"}
      <p class="success" role="status">{noticeKey(client)} この操作は確定しました。</p>
    {:else if phase === "stopped"}
      <p class="warning" role="status">
        {noticeKey(client)}
        {STOPPED}{shared ? "" : LEGACY_IN_FLIGHT}
      </p>
    {:else if phase === "not_recorded"}
      <p class="warning" role="status">{noticeKey(client)} {NOT_RECORDED}</p>
    {:else if phase === "newer"}
      <p class="warning" role="status">{noticeKey(client)} {NEWER_COPY}</p>
    {:else if phase === "repaired"}
      <p class="warning" role="status">{noticeKey(client)} {REPAIRED}</p>
    {:else if phase === "repaired_kept"}
      <p class="warning" role="status">{noticeKey(client)} {REPAIRED_KEPT}</p>
    {:else}
      <p class="warning" role="status">{noticeKey(client)} {UNKNOWN_OUTCOME}</p>
    {/if}
    {#if entry.residue === true && phase !== "stopped" && phase !== "reapproved"}
      <p class="warning" role="status" data-testid="residue">{RESIDUE}</p>
    {/if}
  </div>
{/snippet}

{#if single}
  {#if entry !== undefined}{@render singleNotice(client, entry)}{/if}
{:else}
  {@render narrowingNotice(client, place === "list", entry)}
{/if}

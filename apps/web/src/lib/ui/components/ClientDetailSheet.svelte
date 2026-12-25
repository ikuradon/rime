<script lang="ts">
  // oxlint-disable import/max-dependencies -- シートの部品（表示・権限の欄・編集の欄）の import
  // 接続アプリの詳細のシート（docs/ui-sheets.md 1 章、`/clients?sheet=client&c=<クライアント鍵の先頭 16 桁>`。
  // docs/ui-s6-plan.md 1.1）。今のカードの操作の部分のすべて（権限の欄・ブロックの解除・版 1 の編集・切断・切断の
  // 再試行・ブロック）を置く。操作の様子・走っている処理・通知の持ち主はページで、この部品は表示と呼び出しだけ。
  // 見出しは「接続アプリの詳細」。アプリの申告の名前は、見出し・窓の題・ボタンの名前・aria-label に入れない（7 章）。
  // jsdom の試験の都合（4.1）: カードの開くボタンと同じ名前（「権限」「詳細」）のボタンを置かない。ブロックの解除の欄を
  // 開いている間は「ブロックを解除する」を出さない。
  import type { Snippet } from "svelte";
  import type { Permissions } from "../../policy/index.ts";
  import type { PermissionTemplate } from "../../signer/templates.ts";
  import { NO_META } from "../client-meta.ts";
  import {
    cryptoGrants,
    keepsPeerDecryption,
    kindSwitches,
    largeRanges,
    lastUsedText,
    SHARED_GRANT_NOTE,
    SHARED_KIND_NOTE,
    type ClientStatus,
    type CryptoGrant,
    type RangeSummary,
  } from "../client-view.ts";
  import type { ClientRow } from "../clients.ts";
  import { formatKindRanges, MINIMAL_PERMISSIONS } from "../permissions.ts";
  import type { SheetController } from "../sheet/controller.svelte.ts";
  import Icon from "./Icon.svelte";
  import PermissionEditor from "./PermissionEditor.svelte";
  import Sheet from "./Sheet.svelte";
  import TemplateChoice from "./TemplateChoice.svelte";
  import UnverifiedClient from "./UnverifiedClient.svelte";

  let {
    controller,
    row,
    status,
    shared,
    busy,
    userKey,
    now,
    editing,
    template = $bindable(),
    retryLogout,
    notices,
    onunblock,
    onreauthorize,
    oncanceledit,
    onapprove,
    onunblockshared,
    onsetkind,
    onsetdecryptall,
    onrevokegrant,
    onrevokerange,
    onrevokeall,
    onblock,
    onlogout,
    onretrylogout,
  }: {
    controller: SheetController;
    /** 開いたときに束ねた完全な鍵の行（1.5）。 */
    row: ClientRow;
    status: ClientStatus;
    shared: boolean;
    busy: boolean;
    userKey: string;
    now: number;
    /** 開いている編集の欄（送っていない入力。シートを閉じたらページが捨てる）。 */
    editing: "unblock" | "reauthorize" | undefined;
    template: PermissionTemplate;
    /** 「切断を再試行する」を出す（保存した切断がある・前の切断が止まった）。 */
    retryLogout: boolean;
    /** このアプリの通知（1.4 の `placeOf` がシートの側のもの）と、門の文。 */
    notices: Snippet;
    onunblock: () => void;
    onreauthorize: () => void;
    oncanceledit: () => void;
    onapprove: (permissions: Permissions) => void;
    onunblockshared: () => void;
    onsetkind: (kind: number, on: boolean) => void;
    /** DM の読み取り。ON の前の警告は、ページが窓で出す。 */
    onsetdecryptall: (on: boolean) => void;
    onrevokegrant: (grant: CryptoGrant) => void;
    onrevokerange: (range: RangeSummary) => void;
    onrevokeall: () => void;
    onblock: () => void;
    onlogout: () => void;
    onretrylogout: () => void;
  } = $props();

  const switches = $derived(kindSwitches(row));
  const id = $props.id();
</script>

<Sheet {controller} title="接続アプリの詳細">
  <UnverifiedClient meta={NO_META} client={row.client} />
  <div class="legend app-states">
    <span class={`badge ${status.tone}`} data-testid="sheet-status">
      {#if status.id === "blocked"}<Icon name="x" size="s" />
      {:else if status.id === "connected"}<Icon name="check" size="s" />
      {:else if status.id === "unlinked" || status.id === "reauthorize"}<Icon
          name="warn"
          size="s"
        />
      {:else if status.id === "logging_out"}<Icon name="refresh" size="s" />
      {/if}
      {status.label}
    </span>
  </div>
  {#if status.detail !== ""}<p class="muted small">{status.detail}</p>{/if}
  {#if shared && status.id === "connected"}
    <p class="muted small">この端末で確認できた最後の利用: {lastUsedText(row, now)}</p>
  {/if}

  {@render notices()}

  {#if editing === "unblock"}
    {#if shared}
      <TemplateChoice requested={null} showClaims={false} bind:template />
      <div class="actions">
        <button type="button" disabled={busy} onclick={onunblockshared}> 解除して承認する </button>
        <button type="button" class="secondary" onclick={oncanceledit}>やめる</button>
      </div>
    {:else}
      <PermissionEditor
        initial={MINIMAL_PERMISSIONS}
        submitLabel="解除して承認する"
        {busy}
        onsubmit={onapprove}
        oncancel={oncanceledit}
      />
    {/if}
  {:else if editing === "reauthorize"}
    <PermissionEditor
      initial={row.permissions !== undefined && row.permissions.methods.length > 0
        ? row.permissions
        : MINIMAL_PERMISSIONS}
      submitLabel="この権限にする"
      {busy}
      onsubmit={onapprove}
      oncancel={oncanceledit}
    />
  {:else}
    {#if row.blocked}
      <div class="actions">
        <button type="button" disabled={busy} onclick={onunblock}>ブロックを解除する</button>
      </div>
    {:else if retryLogout || (row.session?.state === "known" && status.id !== "logging_out") || status.id !== "connected"}
      <div class="actions">
        {#if retryLogout}
          <button type="button" class="secondary" disabled={busy} onclick={onretrylogout}>
            切断を再試行する
          </button>
        {:else if row.session?.state === "known" && status.id !== "logging_out"}
          <button type="button" class="danger" disabled={busy} onclick={onlogout}>切断</button>
        {/if}
        {#if status.id !== "connected"}
          <button type="button" class="danger" disabled={busy} onclick={onblock}>
            ブロックする
          </button>
        {/if}
      </div>
    {/if}

    {#if status.id === "connected"}
      <section class="perm-panel" id={`${id}-perm`} aria-label="このアプリの権限">
        <h3 class="section">確認なしで署名する種類</h3>
        {#if shared}
          <div class="list switches">
            {#each switches as item (item.kind)}
              <label class="inline switch-row">
                <input
                  type="checkbox"
                  role="switch"
                  class="sw"
                  checked={item.on}
                  disabled={busy}
                  onchange={(event) => {
                    // 表示は保存した結果（取り直した一覧）に従う。押した時点では元に戻し、確定後に反映する。
                    const on = event.currentTarget.checked;
                    event.currentTarget.checked = item.on;
                    onsetkind(item.kind, on);
                  }}
                />
                <span class="tx">
                  <b>{item.label}</b>
                  <span>{item.on ? "確認なしで署名" : "署名のたびに確認"}</span>
                </span>
              </label>
            {/each}
          </div>
        {:else}
          <!-- 版 1 は表示だけ。変えるときは「詳しく設定する」（従来の編集）。 -->
          {@const granted = switches.filter((item) => item.on)}
          <ul class="list" aria-label="確認なしで署名する種類の一覧">
            {#each granted as item (item.kind)}
              <li><span class="tx"><b>{item.label}</b></span></li>
            {:else}
              <li><span class="tx"><span>ありません。</span></span></li>
            {/each}
          </ul>
        {/if}
        {#each largeRanges(row) as range (`${range.from}-${range.to}`)}
          <ul class="list" aria-label="旧版の大きな範囲">
            <li>
              <span class="tx">
                <b>旧版の範囲 kind {range.from}-{range.to}</b>
                <span>
                  上に出ていない通常の種類も、ほかに {range.hidden} 種類、確認なしで署名します。
                </span>
              </span>
              {#if shared}
                <button
                  type="button"
                  class="secondary small"
                  disabled={busy}
                  onclick={() => {
                    onrevokerange(range);
                  }}
                >
                  範囲をまとめて取り消す
                </button>
              {/if}
            </li>
          </ul>
        {/each}
        {#if shared}
          <p class="muted small" data-testid="shared-note">{SHARED_KIND_NOTE}</p>
          <p class="muted small">{SHARED_GRANT_NOTE}</p>
          {#if (row.permissionsV2?.legacyKindRanges ?? []).length > 0}
            <p class="notice" data-testid="legacy-ranges">
              旧版で許可した範囲: kind {formatKindRanges(
                row.permissionsV2?.legacyKindRanges ?? [],
              )}。
              範囲の中の通常の種類は確認なしで署名します。上のスイッチで一つずつ切れます（大きな範囲は、上の「範囲をまとめて取り消す」で取り消せます）。
            </p>
          {/if}
          <h3 class="section">DM の読み取り</h3>
          {@const reads = row.permissionsV2?.decryptAll === true}
          <div class="list switches">
            <label class="inline switch-row">
              <input
                type="checkbox"
                role="switch"
                class="sw"
                checked={reads}
                disabled={busy}
                onchange={(event) => {
                  const on = event.currentTarget.checked;
                  event.currentTarget.checked = reads;
                  onsetdecryptall(on);
                }}
              />
              <span class="tx">
                <b>DM をすべて読む</b>
                <span class={reads ? "warn-text" : ""}>
                  {reads
                    ? "どの相手との DM も、古いものも含めて、確認なしで読めます"
                    : "DM を読むたびに、相手ごとに確認"}
                </span>
              </span>
            </label>
          </div>
          {#if reads}
            <p class="muted small">
              一度に多くの DM を読むアプリでは、読めないものが出ることがあります
            </p>
          {/if}
          <p class="muted small">
            許可するのは読み取りだけで、DM
            を送ることや署名の扱いは変わりません。自分宛てに暗号化したデータ（ウォレットの情報など）も読めるので、残高を使われる場合があります。
            {#if reads && keepsPeerDecryption(row)}
              これとは別に、相手を決めて許可した復号があり、これを切っても残ります。下の「個別の許可」で取り消せます。
            {/if}
          </p>
          <h3 class="section">「今後自動」にした個別の許可</h3>
          {@const grants = cryptoGrants(row, userKey)}
          {#if grants.length === 0}
            <p class="muted small">ありません。</p>
          {:else}
            <ul class="list" aria-label="個別の許可の一覧">
              {#each grants as grant (`${grant.method}:${grant.peer}`)}
                <li>
                  <span class="ic"><Icon name="key" /></span>
                  <span class="tx">
                    <b>{grant.title}</b>
                    <span class={grant.warning ? "warn-text" : ""}>{grant.note}</span>
                  </span>
                  <button
                    type="button"
                    class="secondary small"
                    disabled={busy}
                    aria-label={`「${grant.title}」を取り消す`}
                    onclick={() => {
                      onrevokegrant(grant);
                    }}
                  >
                    取り消す
                  </button>
                </li>
              {/each}
            </ul>
          {/if}
        {:else}
          <p class="muted small">
            ここに無い種類は確認なしでは署名しません（従来の方式では拒否します）。メソッドや範囲は「詳しく設定する」で変えられます。
          </p>
          <div class="actions">
            <button type="button" class="secondary" disabled={busy} onclick={onreauthorize}>
              詳しく設定する
            </button>
          </div>
        {/if}
        <div class="actions">
          <button type="button" class="secondary" disabled={busy} onclick={onrevokeall}>
            すべての許可を取り消す
          </button>
          <button type="button" class="danger" disabled={busy} onclick={onblock}>
            ブロックする
          </button>
        </div>
      </section>
    {/if}
  {/if}
</Sheet>

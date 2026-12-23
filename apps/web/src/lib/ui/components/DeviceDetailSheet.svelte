<script lang="ts">
  // 端末の詳細のシート（docs/ui-sheets.md 1 章、`/devices?sheet=device&d=<端末鍵の先頭 16 桁>`）。状態と、失効・
  // 失効の取り消し。失効の確かめは、シートの上の確かめの窓に出す。送信中は五つの
  // 手段のどれでも閉じず、理由の一行「送っています…」を出す（4.2。ガードはページが持つ）。
  // 操作の処理と結果の文はページが持ち、シートが開いている間はシートの中にだけ出す（4.1）。
  import type { DeviceInfo } from "@rime/api-types";
  import type { SheetController } from "../sheet/controller.svelte.ts";
  import type { SendGateState } from "../send-gate.svelte.ts";
  import { keyStart, KIND_LABELS, kitGraceEnded, kitGraceMessage, stateLabel } from "../devices.ts";
  import Sheet from "./Sheet.svelte";

  let {
    controller,
    device,
    self,
    now,
    current,
    pending,
    advise = true,
    stale = false,
    unchecked = false,
    busy,
    gate,
    onRecheck,
    error,
    notice,
    onRevoke,
    onCancelGrace,
  }: {
    controller: SheetController;
    device: DeviceInfo;
    /** この端末の鍵。 */
    self: string | undefined;
    /** サーバ時刻（猶予の期限の判断）。 */
    now: number;
    /** 今のキットの世代。 */
    current: number | undefined;
    /** 権限ログの公開待ちのキット。 */
    pending: boolean;
    /** 猶予中のキットに、心当たりがなければ取り消すよう勧める。 */
    advise?: boolean;
    /** 一覧が古いか、読めていない。状態を今のものとして出さず、状態によって変わる操作（失効の取り消し）を出さない。 */
    stale?: boolean;
    /** 権限ログの公開を、まだ一度も確かめていない。 */
    unchecked?: boolean;
    busy: boolean;
    /** 同じ端末への送信の、ブラウザの中の排他の状態（F1）。 */
    gate: SendGateState;
    onRecheck: () => void;
    error: string;
    notice: string;
    onRevoke: () => void;
    onCancelGrace: () => void;
  } = $props();

  const grace = $derived(kitGraceMessage(device, now, advise, stale));
  // 送れないとき（同じ端末への送信の排他。`SendGate` の `blocked` と同じ）。
  const blocked = $derived(gate !== "idle" && gate !== "sending");

  function when(seconds: number): string {
    return new Date(seconds * 1000).toLocaleString("ja-JP");
  }
</script>

<Sheet {controller} title={device.name}>
  {#if error}<p class="error" role="alert">{error}</p>{/if}
  {#if notice}<p class="success" role="status">{notice}</p>{/if}
  <dl class="device-facts">
    <dt>種類</dt>
    <dd>
      {KIND_LABELS[device.kind]}
      {#if device.device_key === self}<span class="badge ok">この端末</span>{/if}
    </dd>
    <dt>状態</dt>
    <dd>{stateLabel(device, { pending, stale, unchecked })}</dd>
    <dt>追加</dt>
    <dd>{when(device.created_at)}</dd>
    <dt>鍵</dt>
    <dd>{keyStart(device)}</dd>
    {#if device.kit_generation !== undefined}
      <dt>世代</dt>
      <dd>
        {device.kit_generation}{!pending && !stale && device.kit_generation === current
          ? "（最新）"
          : ""}
      </dd>
    {/if}
  </dl>
  {#if grace !== undefined}
    <p class="warning" role={stale ? undefined : "alert"}>{grace}</p>
  {:else if !stale && kitGraceEnded(device, now)}
    <p class="warning" role="status">
      失効の期限に達しました。もう取り消せません。一覧を更新しています。
    </p>
  {/if}
  {#if gate === "elsewhere"}
    <p class="notice" role="status">
      別の画面でこの対象の操作を処理しています。その画面を閉じると、ここで確かめてから続けられます。
    </p>
  {:else if gate === "same-document"}
    <p class="notice" role="status">この画面で前の操作を処理しています。</p>
  {:else if gate === "checking"}
    <p class="notice" role="status">前に送った操作の結果を、一覧で確かめています…</p>
  {:else if gate === "unchecked"}
    <p class="warning" role="status">
      一覧を読めませんでした。前に送った操作の結果は、まだ確かめられていません。
    </p>
    <div class="actions">
      <button type="button" class="secondary" onclick={onRecheck}>もう一度確かめる</button>
    </div>
  {:else if gate === "unreadable" || gate === "unwritable"}
    <!-- 保存の障害（再レビュー t279-2 の F1a・F1c）。印が無いとはみなさず、止めた理由と続ける手段を出す（L73）。 -->
    <p class="warning" role="status">
      {gate === "unreadable"
        ? "この端末の保存を読めないため、この端末への操作を止めています。「確かめる」で一覧と保存をもう一度確かめます。"
        : "この端末の保存に書けないため、操作を保留しています。「確かめる」で保存をもう一度確認できます。失効は、ほかの登録済みの端末からも行えます。"}
    </p>
    <div class="actions">
      <button type="button" class="secondary" onclick={onRecheck}>確かめる</button>
    </div>
  {:else if gate === "unsupported"}
    <p class="warning" role="status">この操作を続けるには、新しい版の画面を開き直してください。</p>
  {:else if gate === "unavailable"}
    <p class="warning" role="status">
      このブラウザでは、この端末への操作を一回だけ送ることを確かめられないため、送りません。
    </p>
  {/if}
  {#if device.state === "active" || device.state === "revocation_pending"}
    <div class="actions">
      <!-- 猶予の間にもう一度頼んでも、サーバは最初の期限を変えない。「失効する」は出さない。 -->
      {#if device.state === "revocation_pending" && stale && !kitGraceEnded(device, now)}
        <p class="muted">一覧を読み直せると、ここで失効を取り消せます。</p>
      {:else if device.state === "revocation_pending" && !kitGraceEnded(device, now)}
        <button type="button" class="secondary" disabled={busy || blocked} onclick={onCancelGrace}>
          失効を取り消す
        </button>
      {:else}
        <button type="button" class="danger" disabled={busy || blocked} onclick={onRevoke}>
          失効する
        </button>
      {/if}
    </div>
  {/if}
</Sheet>

<style>
  .device-facts {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 0.35rem 1rem;
    margin: 0 0 1rem;
  }

  .device-facts dt {
    color: var(--muted);
  }

  .device-facts dd {
    margin: 0;
  }
</style>

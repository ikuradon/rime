<script lang="ts">
  // 端末の詳細のシート（docs/ui-sheets.md 1 章、`/devices?sheet=device&d=<端末鍵の先頭 16 桁>`）。状態と、失効・
  // 失効の取り消し。失効の確かめは今の `window.confirm` の文のまま、シートの上の確かめの窓に出す。送信中は五つの
  // 手段のどれでも閉じず、理由の一行「送っています…」を出す（4.2。ガードはページが持つ）。
  // 操作の処理と結果の文はページが持ち、シートが開いている間はシートの中にだけ出す（4.1）。
  import type { DeviceInfo } from "@rime/api-types";
  import type { SheetController } from "../sheet/controller.svelte.ts";
  import { KIND_LABELS, kitGraceEnded, kitGraceMessage, STATE_LABELS } from "../devices.ts";
  import Sheet from "./Sheet.svelte";

  let {
    controller,
    device,
    self,
    now,
    current,
    pending,
    busy,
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
    busy: boolean;
    error: string;
    notice: string;
    onRevoke: () => void;
    onCancelGrace: () => void;
  } = $props();

  const grace = $derived(kitGraceMessage(device, now));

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
    <dd>{pending ? "権限ログの公開待ち" : STATE_LABELS[device.state]}</dd>
    <dt>追加</dt>
    <dd>{when(device.created_at)}</dd>
    {#if device.kit_generation !== undefined}
      <dt>世代</dt>
      <dd>
        {device.kit_generation}{!pending && device.kit_generation === current ? "（最新）" : ""}
      </dd>
    {/if}
  </dl>
  {#if grace !== undefined}
    <p class="warning" role="alert">{grace}</p>
  {:else if kitGraceEnded(device, now)}
    <p class="warning" role="status">
      失効の期限に達しました。もう取り消せません。一覧を更新しています。
    </p>
  {/if}
  {#if device.state === "active" || device.state === "revocation_pending"}
    <div class="actions">
      {#if device.state === "revocation_pending" && !kitGraceEnded(device, now)}
        <button type="button" class="secondary" disabled={busy} onclick={onCancelGrace}>
          失効を取り消す
        </button>
      {/if}
      <button type="button" class="danger" disabled={busy} onclick={onRevoke}>失効する</button>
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

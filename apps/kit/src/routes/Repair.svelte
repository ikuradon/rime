<script lang="ts">
  // F9 の復旧（docs/i6-log-repair.md）。キットで X を確かめた後の、開始・対象の確認と同意・失効・新しいブラウザへの
  // 引継ぎ。画面の文は lib/ui/repair-text.ts（L73）。N は公開まで端末一覧を読めないので、一覧はこのキットが読む。
  import { onDestroy, onMount } from "svelte";
  import { RecoveryChannel } from "../../../web/src/lib/account/recovery-channel.ts";
  import { recoveryError, webOrigin } from "../../../web/src/lib/account/recovery-runtime.ts";
  import {
    pendingKitRevocation,
    type RepairBegin,
    type RepairKit,
    type RepairTarget,
  } from "../../../web/src/lib/account/repair-kit.ts";
  import { sendRepair, type RepairStep } from "../../../web/src/lib/account/repair-flow.ts";
  import { ApiFailure, opId } from "../../../web/src/lib/api/index.ts";
  import {
    REPAIR_CONFIRM_FINAL,
    REPAIR_CONFIRM_SELF,
    REPAIR_CONFIRM_TARGETS,
    REPAIR_ENDED,
    REPAIR_EXPIRED_KITS,
    REPAIR_KIT_TARGET,
    REPAIR_OWNER_NOTICE,
    REPAIR_REVOKE_STORED,
    REPAIR_REVOKE_UNKNOWN,
    REPAIR_REVOKED,
    REPAIR_UNUSABLE,
    repairOccupied,
    repairReservation,
  } from "../../../web/src/lib/ui/repair-text.ts";
  import { RepairUnavailable } from "../../../web/src/lib/sync/repair-diagnosis.ts";

  let { kit }: { kit: RepairKit } = $props();

  type LogRepairRound = RepairBegin["round"];
  type DeviceList = Awaited<ReturnType<RepairKit["list"]>>;

  type Phase =
    "diagnosed" | "own" | "other" | "revoked" | "continuing" | "published" | "ended" | "unusable";
  let phase = $state<Phase>("diagnosed");
  let round = $state.raw<LogRepairRound>();
  let targetCount = $state(0);
  let targets = $state.raw<RepairTarget[]>([]);
  let list = $state.raw<DeviceList>();
  let expired = $state.raw<string[]>([]);
  /** この回の失効の要求を前に保存して送っている（同じ要求で確定を照合する。新しい同意は取らない）。 */
  let storedRevoke = $state(false);
  let confirmSelf = $state(false);
  let confirmFinal = $state(false);
  let busy = $state(false);
  let status = $state("");
  let error = $state("");
  let unknownRevoke = $state(false);
  let kitIsTarget = $state(false);
  let now = $state(0);
  let channel: RecoveryChannel | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  const reservation = $derived(
    list === undefined ? undefined : pendingKitRevocation(list, kit.key, now),
  );
  const remaining = $derived(round === undefined ? 0 : Math.max(0, round.expires_at - now));
  const authors = $derived(targets.filter((target) => target.reason === "author"));
  const descendants = $derived(targets.filter((target) => target.reason === "descendant"));

  const progress: Record<RepairStep, string> = {
    offering: "新しいブラウザに A と B の持ち分を再共有しています。",
    saving: "新しいブラウザが持ち分を保存しています。",
    transferring: "作り直した状態と委任を新しいブラウザに渡しています。",
    publishing: "新しいブラウザが範囲を確かめて、新しい世代を公開しています。",
  };

  const nameOf = (key: string) =>
    list?.devices.find((device) => device.device_key === key)?.name || "名前のないキット";

  const kindLabel = (target: RepairTarget) =>
    target.kind === "browser" ? "端末" : target.kind === "recovery_kit" ? "キット" : "不明";

  function minutes(seconds: number): string {
    const m = Math.floor(seconds / 60);
    const s = seconds % 60;
    return `${m} 分 ${String(s).padStart(2, "0")} 秒`;
  }

  onMount(() => {
    now = kit.now();
    timer = setInterval(() => {
      now = kit.now();
    }, 1000);
    void refreshList();
  });

  onDestroy(() => {
    if (timer !== undefined) clearInterval(timer);
    channel?.close();
  });

  async function refreshList() {
    try {
      list = await kit.list();
      now = kit.now();
    } catch {
      // 一覧を読めないときは予約の表示を出さない（断定しない）。
    }
  }

  function fail(cause: unknown) {
    if (cause instanceof RepairUnavailable) {
      kitIsTarget = cause.reason === "kit";
      phase = "unusable";
      return;
    }
    error = recoveryError(cause);
  }

  async function run(work: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error = "";
    try {
      await work();
    } catch (cause) {
      fail(cause);
    } finally {
      busy = false;
      now = kit.now();
    }
  }

  function begin(replace?: LogRepairRound) {
    void run(async () => {
      status = "現行の規則で範囲を確かめ、復旧の回を始めています。";
      try {
        const begun = await kit.begin(replace);
        round = begun.round;
        targetCount = begun.targetCount;
        if (begun.kind === "other") {
          phase = "other";
          return;
        }
        expired = begun.expiredKits;
        storedRevoke = begun.storedRevoke;
        unknownRevoke = false;
        list = await kit.list();
        targets = kit.targets(list);
        confirmSelf = false;
        confirmFinal = false;
        phase = "own";
      } finally {
        status = "";
      }
    });
  }

  function revoke() {
    if (!storedRevoke && (!confirmSelf || !confirmFinal)) return;
    void run(async () => {
      status = "一覧の端末とキットを失効させています。";
      unknownRevoke = false;
      try {
        await kit.revoke();
        phase = "revoked";
      } catch (cause) {
        // 応答を失った場合は確定したか分からない。同じ要求の再送で確かめる。
        if (
          cause instanceof ApiFailure &&
          (cause.code === "network" || cause.code === "unavailable")
        )
          unknownRevoke = true;
        throw cause;
      } finally {
        status = "";
      }
    });
  }

  function cancel() {
    const target = round;
    if (target === undefined) return;
    void run(async () => {
      status = "この復旧を中止しています。";
      try {
        await kit.cancel(target);
        phase = "ended";
      } finally {
        status = "";
      }
    });
  }

  function cancelOwnReservation() {
    void run(async () => {
      await kit.cancelOwnRevocation();
      await refreshList();
    });
  }

  function continueInBrowser() {
    if (busy) return;
    const nonce = opId();
    const peer = window.open(new URL(`/recover#repair-${nonce}`, webOrigin), "_blank", "popup");
    if (!peer) {
      error = "ポップアップを許可してから、もう一度お試しください。";
      return;
    }
    channel = new RecoveryChannel(peer, webOrigin, nonce);
    const opened = channel;
    void run(async () => {
      phase = "continuing";
      status = "新しいブラウザの準備を待っています。";
      try {
        await sendRepair(opened, kit, (step) => {
          status = progress[step];
          expired = kit.expiredKits;
        });
        phase = "published";
      } catch (cause) {
        phase = "revoked";
        opened.reportFailure(cause);
        throw cause;
      } finally {
        status = "";
        opened.close();
      }
    });
  }
</script>

<section aria-labelledby="repair-title">
  <h2 id="repair-title">権限ログの復旧</h2>
  {#if phase === "diagnosed"}
    <p role="status">
      このキットで、権限ログが最初に読めなくなった位置（{kit.diagnosis.failed.seq} 番目）を確かめました。
      その直前（{kit.diagnosis.previous.head.seq} 番目）までは検証できています。
    </p>
    <p>{REPAIR_OWNER_NOTICE}</p>
    <p>開始すると、最後の公開まで 30 分以内に終える必要があります。延長はできません。</p>
    {#if reservation}
      <p class="warning" role="status">{repairReservation(reservation.at)}</p>
      <p>
        <button type="button" class="secondary" disabled={busy} onclick={cancelOwnReservation}>
          失効の予約を取り消す
        </button>
      </p>
    {/if}
    <p><button type="button" disabled={busy} onclick={() => begin()}>復旧を始める</button></p>
  {:else if phase === "other" && round}
    <p class="warning" role="status">{repairOccupied(targetCount)}</p>
    <p>残り {minutes(remaining)}</p>
    <p>
      <button type="button" disabled={busy || remaining === 0} onclick={cancel}>
        この復旧を中止する
      </button>
    </p>
  {:else if phase === "own" && round}
    <p>残り {minutes(remaining)}（延長はできません）</p>
    <p role="status">{REPAIR_CONFIRM_TARGETS}</p>
    {#if expired.length > 0}
      <div class="warning" role="status">
        <p>{REPAIR_EXPIRED_KITS}</p>
        <ul aria-label="予約時刻を過ぎたキット">
          {#each expired as key (key)}
            <li><b>{nameOf(key)}</b><code>{key}</code></li>
          {/each}
        </ul>
      </div>
    {/if}
    <h3>範囲で書込み・委任した端末とキット（{authors.length} 件）</h3>
    <ul aria-label="範囲で書込み・委任">
      {#each authors as target (target.key)}
        <li>
          <b>{target.name || "名前のない端末"}</b>（{kindLabel(target)}）<code>{target.key}</code>
        </li>
      {/each}
    </ul>
    <h3>範囲内に追加された端末とキット（{descendants.length} 件）</h3>
    <ul aria-label="範囲内に追加">
      {#each descendants as target (target.key)}
        <li>
          <b>{target.name || "名前のない端末"}</b>（{kindLabel(target)}）<code>{target.key}</code>
        </li>
      {:else}
        <li>なし</li>
      {/each}
    </ul>
    {#if storedRevoke}
      <p class="warning" role="status">{REPAIR_REVOKE_STORED}</p>
    {:else}
      <label class="check">
        <input type="checkbox" bind:checked={confirmSelf} disabled={busy} />
        {REPAIR_CONFIRM_SELF}
      </label>
      <label class="check">
        <input type="checkbox" bind:checked={confirmFinal} disabled={busy} />
        {REPAIR_CONFIRM_FINAL}
      </label>
    {/if}
    {#if unknownRevoke}
      <p class="warning" role="status">{REPAIR_REVOKE_UNKNOWN}</p>
    {/if}
    <p class="actions">
      <button
        type="button"
        disabled={busy || (!storedRevoke && (!confirmSelf || !confirmFinal)) || remaining === 0}
        onclick={revoke}
      >
        {storedRevoke ? "前の失効の要求を照合する" : "一覧の端末とキットを失効させる"}
      </button>
      <button type="button" class="secondary" disabled={busy} onclick={cancel}>中止する</button>
    </p>
  {:else if (phase === "revoked" || phase === "continuing") && round}
    <p role="status">{REPAIR_REVOKED}</p>
    <p>残り {minutes(remaining)}（延長はできません）</p>
    {#if expired.length > 0}
      <div class="warning" role="status">
        <p>{REPAIR_EXPIRED_KITS}</p>
        <ul aria-label="予約時刻を過ぎたキット">
          {#each expired as key (key)}
            <li><b>{nameOf(key)}</b><code>{key}</code></li>
          {/each}
        </ul>
      </div>
    {/if}
    <p>新しいウィンドウで、このブラウザを新しい端末として登録し、同じ復旧を公開まで続けます。</p>
    <p class="actions">
      <button type="button" disabled={busy || remaining === 0} onclick={continueInBrowser}>
        新しいブラウザで続ける
      </button>
      <button type="button" class="secondary" disabled={busy} onclick={cancel}>中止する</button>
    </p>
  {:else if phase === "published"}
    <p role="status">
      新しいブラウザから、公開の完了の報告を受けました。このキットは公開と同時に使えなくなります。新しいブラウザで新しいキットを作ってください。
    </p>
  {:else if phase === "ended"}
    <p role="status">{REPAIR_ENDED}</p>
    <p>
      <button type="button" disabled={busy} onclick={() => begin()}>
        このキットで復旧を始める
      </button>
    </p>
  {:else if phase === "unusable"}
    <p class="error" role="alert">{REPAIR_UNUSABLE}</p>
    {#if kitIsTarget}<p>{REPAIR_KIT_TARGET}</p>{/if}
    <p>
      別の有効なキットを使うか、アプリを更新してからもう一度お試しください。解決しない場合はサポートに連絡してください。
    </p>
  {/if}
  {#if status}
    <p role="status" class="status">{status}</p>
  {/if}
  {#if error}
    <p role="alert" class="error">{error}</p>
  {/if}
</section>

<style>
  section {
    margin-top: 1.5rem;
  }

  ul {
    padding-left: 1.2rem;
  }

  li {
    margin: 0.35rem 0;
    overflow-wrap: anywhere;
  }

  code {
    display: block;
    font-size: 0.78rem;
    color: #415665;
  }

  .check {
    display: flex;
    gap: 0.5rem;
    align-items: flex-start;
    margin: 0.75rem 0;
    font-weight: 400;
  }

  .check input {
    margin: 0.35rem 0 0;
  }

  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.6rem;
  }

  button {
    display: inline-block;
    padding: 0.55rem 1rem;
    border: 1px solid transparent;
    border-radius: 0.4rem;
    background: #0b415c;
    color: white;
    font: inherit;
  }

  button:disabled {
    color: #415665;
    background: #e5edf2;
  }

  .secondary {
    background: white;
    color: #0b415c;
    border-color: #0b415c;
  }

  .warning,
  .status,
  .error {
    padding: 0.65rem 0.9rem;
    border-radius: 0.4rem;
    background: #fff8e1;
  }

  .status {
    background: #edf4f7;
  }

  .error {
    background: #fff1ed;
    color: #8c2721;
  }
</style>

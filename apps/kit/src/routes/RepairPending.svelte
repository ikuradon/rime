<script lang="ts">
  // L129 の「K・ほかの端末: 一覧に件数があり、ログの読取りが 503」と、その状態をこの端末が初めて観測してから 30 分以上
  // の行（docs/i6-log-repair.md「共通: 利用者に見えるもの」）。キットの通常の読取りが 503 で、一覧の件数だけを照合できた。
  // 30 分を過ぎたら中止の導線を出す。件数だけでは中止の対象が分からないので、導線はまず認証済みの照会で回を確かめ、
  // 段階 U の保留（L129-2）にある回だけを画面に示す。中止は、示した回（ID と世代）と送る直前の照会の回が一致し、
  // なお保留にあるときだけ、照会が返した本文で送る。別の回・保留でない回では送らず、表示を更新する。受付と拒否の文は
  // L129 の行のとおり。応答を確かめられない中止は結果不明とし、同じ中止の再送で確かめる。
  import { onDestroy, onMount } from "svelte";
  import {
    cancelOutcomeUnknown,
    sameRepairRound,
    type RepairFound,
    type RepairKit,
  } from "../../../web/src/lib/account/repair-kit.ts";
  import { ApiFailure, opId } from "../../../web/src/lib/api/index.ts";
  import { recoveryError } from "../../../web/src/lib/account/recovery-runtime.ts";
  import {
    REPAIR_CANCEL_REFUSED,
    REPAIR_CANCEL_UNKNOWN,
    REPAIR_CANCELLED,
    REPAIR_CANCELLED_RESTART,
    REPAIR_OVERDUE,
    REPAIR_OVERDUE_MS,
    repairInProgress,
    repairOccupied,
  } from "../../../web/src/lib/ui/repair-text.ts";

  let {
    count,
    since,
    open,
    onrecheck,
    onrestart,
  }: {
    count: number;
    /** この状態を、このページが初めて観測した時刻（performance.now()）。 */
    since: number;
    /** キットで公開鎖を読み直して診断する。読めた（復旧は要らない）なら undefined。 */
    open: () => Promise<RepairKit | undefined>;
    /** 通常の照合からやり直す（保留でない回が返った、または利用者の再確認）。 */
    onrecheck: () => void;
    /** 中止の後、このキットで新しい回を始める（キットの所有を渡す）。 */
    onrestart: (kit: RepairKit) => void;
  } = $props();

  let clock = $state(performance.now());
  let busy = $state(false);
  let refused = $state(false);
  let error = $state("");
  let cancelled = $state(false);
  /** 照会で確かめた、段階 U の保留にある回（利用者に示して中止の確認を待つ）。 */
  let found = $state.raw<RepairFound>();
  /** 送ったが応答を確かめられなかった中止（同じ本文と op_id で送り直して確かめる）。 */
  type PendingCancel = { round: RepairFound["round"]; operation: string; outside: boolean };
  let pendingCancel = $state.raw<PendingCancel>();
  let kit: RepairKit | undefined;
  let restart = $state.raw<RepairKit>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let disposed = false;

  /** 示した保留の回が別の回に変わった時刻。新しく確認した回を起点に 30 分を測り直す。 */
  let restarted = $state<number>();
  const overdue = $derived(clock - (restarted ?? since) >= REPAIR_OVERDUE_MS);

  /** 照会で確かめた保留の回を示す。前に示した回と違えば、その時刻から 30 分を測り直す。 */
  function show(current: RepairFound) {
    if (found !== undefined && !sameRepairRound(found.round, current.round))
      restarted = performance.now();
    if (pendingCancel !== undefined && !sameRepairRound(pendingCancel.round, current.round))
      pendingCancel = undefined;
    found = current;
  }

  onMount(() => {
    timer = setInterval(() => {
      clock = performance.now();
    }, 1000);
  });

  onDestroy(() => {
    disposed = true;
    if (timer !== undefined) clearInterval(timer);
    kit?.free();
    restart?.free();
  });

  function failed(cause: unknown) {
    // 通信の途絶は中止したか分からない。それ以外は、理由を推測せずに拒否の文だけを出す。
    if (cause instanceof ApiFailure && cause.code === "network") error = recoveryError(cause);
    else refused = true;
  }

  async function step(work: () => Promise<void>) {
    if (busy) return;
    busy = true;
    refused = false;
    error = "";
    try {
      await work();
    } catch (cause) {
      failed(cause);
    } finally {
      busy = false;
    }
  }

  /** 認証済みの照会で、中止できる回（段階 U の保留）を確かめて示す。保留でなければ通常の照合に戻す。 */
  function inquire() {
    void step(async () => {
      kit ??= await open();
      if (kit === undefined) {
        refused = true;
        return;
      }
      const current = await kit.discover();
      if (!current.held) {
        onrecheck();
        return;
      }
      show(current);
    });
  }

  /**
   * 示した回に結んで中止する。送る直前の照会で、同じ回（ID と世代）がなお保留にある場合だけ、照会が返した本文で送る。
   * 結果が分からなかった中止は、同じ本文と op_id で送り直して確かめる。
   */
  function cancel() {
    const shown = found;
    const opened = kit;
    if (shown === undefined || opened === undefined) return;
    const pending = pendingCancel;
    void step(async () => {
      if (pending !== undefined) {
        await sendCancel(opened, pending);
        return;
      }
      let current: RepairFound;
      try {
        current = await opened.discover();
      } catch {
        // 保留の回を確かめられなかった。中止は送っていない（理由は推測で示さない）。
        refused = true;
        return;
      }
      if (!current.held) {
        found = undefined;
        onrecheck();
        return;
      }
      if (!sameRepairRound(current.round, shown.round)) {
        // 別の回に変わった。送らずに新しい回を示し、その回を起点に改めて 30 分を待つ。
        show(current);
        return;
      }
      await sendCancel(opened, {
        round: current.round,
        operation: opId(),
        outside: current.outside,
      });
    });
  }

  /** 中止を送る。応答を確かめられない失敗は結果不明として残し、明示の拒否だけを拒否とする。 */
  async function sendCancel(opened: RepairKit, request: PendingCancel) {
    try {
      await opened.cancel(request.round, request.operation);
    } catch (cause) {
      if (cancelOutcomeUnknown(cause)) {
        pendingCancel = request;
        return;
      }
      pendingCancel = undefined;
      throw cause;
    }
    pendingCancel = undefined;
    cancelled = true;
    if (await opened.canRestart(request.outside)) {
      if (disposed) return;
      restart = opened;
      kit = undefined;
    }
  }

  /** 利用者の再確認。結果が分からない中止がある間は照合し直さない（再送の控えを失わない）。 */
  function recheck() {
    if (pendingCancel !== undefined) return;
    onrecheck();
  }

  function begin() {
    const ready = restart;
    if (ready === undefined) return;
    restart = undefined;
    onrestart(ready);
  }
</script>

<section aria-labelledby="repair-pending-title">
  <h2 id="repair-pending-title">権限ログの復旧</h2>
  {#if cancelled}
    <p role="status">{REPAIR_CANCELLED}</p>
    {#if restart}
      <p>{REPAIR_CANCELLED_RESTART}</p>
      <p><button type="button" onclick={begin}>このキットで復旧を始める</button></p>
    {/if}
  {:else}
    <p class="warning" role="status">{repairInProgress(count)}</p>
    {#if overdue}
      <p class="error" role="alert">{REPAIR_OVERDUE}</p>
    {/if}
    {#if found}
      <p class="warning" role="status">{repairOccupied(found.targetCount)}</p>
      <p>
        中止する回: 第 {found.round.generation} 世代（期限 {new Date(
          found.round.expires_at * 1000,
        ).toLocaleString("ja-JP")}）
      </p>
    {/if}
    {#if refused}
      <p class="error" role="alert">{REPAIR_CANCEL_REFUSED}</p>
    {/if}
    {#if pendingCancel}
      <p class="warning" role="status">{REPAIR_CANCEL_UNKNOWN}</p>
    {/if}
    {#if error}
      <p class="error" role="alert">{error}</p>
    {/if}
    <p class="actions">
      {#if overdue && found}
        <button type="button" disabled={busy} onclick={cancel}>この復旧を中止する</button>
      {:else if overdue}
        <button type="button" disabled={busy} onclick={inquire}>中止できる回を確かめる</button>
      {/if}
      <!-- 結果が分からない中止がある間は、照合し直さない（同じ中止の再送で結果を確かめる。L73）。 -->
      <button
        type="button"
        class="secondary"
        disabled={busy || pendingCancel !== undefined}
        onclick={recheck}
      >
        もう一度確認する
      </button>
    </p>
  {/if}
</section>

<style>
  section {
    margin-top: 1.5rem;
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
  .error {
    padding: 0.65rem 0.9rem;
    border-radius: 0.4rem;
    background: #fff8e1;
  }

  .error {
    background: #fff1ed;
    color: #8c2721;
  }
</style>

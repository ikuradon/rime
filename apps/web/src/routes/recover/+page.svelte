<script lang="ts">
  // oxlint-disable import/max-dependencies, eslint/max-lines -- The page receives the 4.7 recovery, the replacement kit and the F9 repair.
  import { onMount } from "svelte";
  import { beforeNavigate, replaceState } from "$app/navigation";
  import { resolve } from "$app/paths";
  import { RecoveryBrowser } from "../../lib/account/recovery.ts";
  import { RecoveryChannel, recoveryNonce } from "../../lib/account/recovery-channel.ts";
  import { withRecoveryLock } from "../../lib/account/recovery-lock.ts";
  import {
    apiOrigin,
    kitOrigin,
    loadKitWasm,
    recoveryError,
    storageBlockedMessage,
    webOrigin,
  } from "../../lib/account/recovery-runtime.ts";
  import {
    acceptPopup,
    publishReplacement,
    receiveRecovery,
    type RecoveryStep,
  } from "../../lib/account/recovery-flow.ts";
  import { Connection, recoveryFollowup } from "../../lib/storage/index.ts";
  import RecoverySteps from "../../lib/ui/components/RecoverySteps.svelte";
  import {
    receiveRepair,
    repairLifetime,
    RepairRoundCancelled,
    type RepairStep,
  } from "../../lib/account/repair-flow.ts";
  import { RepairUnconfirmed } from "../../lib/sync/repair-publish.ts";
  import { recheckRepair } from "../../lib/account/repair-recheck.ts";
  import { ApiFailure } from "../../lib/api/index.ts";
  import { unsupportedReason } from "../../lib/platform/requirements.ts";
  import {
    REPAIR_DONE,
    REPAIR_OVERDUE,
    REPAIR_OVERDUE_MS,
    REPAIR_RECHECK,
    REPAIR_RECHECK_ACTION,
    REPAIR_UNCONFIRMED,
    repairCancelledByKit,
  } from "../../lib/ui/repair-text.ts";
  import {
    deviceRevokedHere,
    notStartedError,
    nothingStarted,
    REVOKED_HERE,
    START_AGAIN,
  } from "../../lib/ui/recovery-start.ts";

  /** Safari のタブ（ホーム画面に追加していない）。開ける画面が限られるので、そこへの道だけを出す。 */
  const tab = unsupportedReason(globalThis) === "install";
  /** 復旧を終えたブラウザで開き直した（続きの段を出す）。 */
  let recovered = $state(false);
  /** 開いてすぐの読み取りが、古いタブのために待っている（後から始めた復旧も、同じ待ちの後ろに並ぶ）。 */
  let blocked = $state(false);
  /** キットのページから開いた、新しいキットの作成のための窓。 */
  let replacing = $state(false);
  let status = $state("");
  let error = $state("");
  let done = $state(false);
  let busy = $state(false);
  let needsKit = $state(false);
  /** 失敗したとき、この保存に復旧の端末が無い（再開できるものが無いので、キットのページからやり直す）。 */
  let unstarted = $state(false);
  /** 失敗したとき、この保存の端末が失効していると、サーバの答えで確かめた（再開はできない）。 */
  let deviceGone = $state(false);
  let framed = $state(false);
  let repairing = $state(false);
  let repairDone = $state(false);
  /** K から、同じ回を中止したと知らせを受けた（`retired` はこの試みの保存を片付けたか）。 */
  let repairCancelled = $state.raw<{ retired: boolean }>();
  /** 回の証拠はあるが、H+1 をまだ確かめられない（L73 の汎用の表示のまま）。 */
  let repairPending = $state(false);
  /** L129: 公開の結果を確かめられないまま保つ再送。端末自身が最初に観測した時刻から 30 分を測る。 */
  let unconfirmed = $state.raw<{ retry: RepairUnconfirmed; since: number }>();
  let overdue = $state(false);
  let overdueTimer: ReturnType<typeof setTimeout> | undefined;
  let held: { recipient: RecoveryBrowser; db: Connection } | undefined;
  /** 保ったブラウザの登録のリースが止まった（期限など）。同じ再送はできず、開き直して記録を確かめる。 */
  let stale = $state(false);
  let releasing: Promise<void> | undefined;
  let channel: RecoveryChannel | undefined;
  let disposed = false;
  const pageLifetime = new AbortController();
  beforeNavigate(({ from, to }) => {
    if (from?.route.id !== to?.route.id) pageLifetime.abort();
  });

  const progress: Record<RecoveryStep, string> = {
    offering: "キットからの再共有を待っています。",
    saving: "新しい端末に A と B の持ち分を保存しています。",
    transferring: "引き継いだ権限ログと委任を検証しています。",
    waiting_to_retire: "復旧に使ったキットの失効を待っています。",
    retiring: "復旧に使ったキットを失効しています。",
    publishing: "新しい世代の権限ログを公開しています。",
  };

  const repairProgress: Record<RepairStep, string> = {
    offering: "キットからの再共有を待っています。",
    saving: "新しいブラウザに A と B の持ち分を保存しています。",
    transferring: "キットから作り直した状態と委任を受け取っています。",
    publishing: "範囲を確かめて、新しい世代の権限ログを公開しています。",
  };

  function holdUnconfirmed(retry: RepairUnconfirmed, recipient: RecoveryBrowser, db: Connection) {
    held = { recipient, db };
    stale = false;
    const ended = () => {
      if (held?.recipient !== recipient || disposed) return;
      freeHeld();
      stale = true;
    };
    if (recipient.signal.aborted) ended();
    else recipient.signal.addEventListener("abort", ended, { once: true });
    const since = unconfirmed?.since ?? performance.now();
    unconfirmed = { retry, since };
    clearTimeout(overdueTimer);
    const left = REPAIR_OVERDUE_MS - (performance.now() - since);
    overdue = left <= 0;
    if (!overdue)
      overdueTimer = setTimeout(() => {
        overdue = true;
      }, left);
  }

  /** 保ったブラウザを閉じる（表示と 30 分の計測は残す）。リースを終えると、上の `ended` は何もしない。 */
  function freeHeld() {
    const current = held;
    held = undefined;
    unconfirmed?.retry.release();
    if (current === undefined) return;
    const { recipient, db } = current;
    // 開き直しは、このリースの解放（所有の印と Web Lock）を待ってから新しいリースを取る。DB は解放の後に閉じる。
    releasing = recipient
      .release()
      .catch(() => {})
      .finally(() => {
        db.close();
      });
    recipient.free();
  }

  function releaseHeld() {
    freeHeld();
    unconfirmed = undefined;
    stale = false;
    clearTimeout(overdueTimer);
  }

  /** 登録の期限の後: 新しく開いたブラウザで、保存した回の証拠から H+1 を確かめて保存する（送り直さない）。 */
  async function recheck() {
    if (busy || !stale) return;
    busy = true;
    error = "";
    status = "保存した記録から、復旧の最後の確定を確かめています。";
    try {
      await releasing;
      // 保った公開の回と候補を渡す（証拠の削除の確定の後に期限が来ても、検証済みの記録の H+1 から完了を確かめる）。
      const published = unconfirmed?.retry.published;
      if (
        await recheckRepair(pageLifetime.signal, () => (status = storageBlockedMessage), published)
      ) {
        releaseHeld();
        repairDone = true;
        done = true;
      }
    } catch (cause) {
      error = recoveryError(cause);
    } finally {
      status = "";
      busy = false;
    }
  }

  /** 同じ公開の本文だけを送り直す（新しい候補は作らない）。 */
  async function confirmAgain() {
    const pending = unconfirmed;
    if (busy || pending === undefined) return;
    busy = true;
    error = "";
    status = "復旧の最後の確定を確かめています。";
    try {
      await pending.retry.retry();
      releaseHeld();
      repairDone = true;
      done = true;
    } catch (cause) {
      // 503・通信の途絶は確定を確かめられなかっただけ。同じ表示のまま、もう一度確かめられる。リースが止まった
      // （stale）なら送り直せなくなっただけで、失敗の文は出さず、開き直しの案内に進む。
      if (
        !stale &&
        !(cause instanceof ApiFailure && (cause.code === "unavailable" || cause.code === "network"))
      )
        error = recoveryError(cause);
    } finally {
      status = "";
      busy = false;
    }
  }

  async function repair(peer: RecoveryChannel) {
    if (disposed || peer.signal.aborted) return;
    const db = new Connection({
      onBlocked: () => {
        status = storageBlockedMessage;
      },
    });
    let recipient: RecoveryBrowser | undefined;
    let keep = false;
    const lifetime = repairLifetime(peer.signal);
    try {
      const wasm = await loadKitWasm();
      if (disposed || peer.signal.aborted) return;
      recipient = await RecoveryBrowser.open(
        wasm,
        db,
        apiOrigin,
        true,
        undefined,
        AbortSignal.any([pageLifetime.signal, lifetime.signal]),
      );
      await receiveRepair(
        peer,
        recipient,
        (step) => {
          status = repairProgress[lifetime.step(step)];
        },
        navigator.storage,
      );
      repairDone = true;
      done = true;
    } catch (cause) {
      if (cause instanceof RepairUnconfirmed && recipient !== undefined) {
        lifetime.hold();
        keep = true;
        holdUnconfirmed(cause, recipient, db);
        return;
      }
      if (cause instanceof RepairRoundCancelled) {
        repairCancelled = { retired: cause.retired };
        return;
      }
      throw cause;
    } finally {
      if (!keep) {
        recipient?.free();
        db.close();
      }
    }
  }

  async function run(peer?: RecoveryChannel, replacement = false) {
    if (busy || window.top !== window) return;
    busy = true;
    status = "復旧端末を確認しています。";
    error = "";
    needsKit = false;
    unstarted = false;
    deviceGone = false;
    repairPending = false;
    try {
      if (window.location.origin !== webOrigin) throw new Error("web_origin");
      if (peer) await acceptPopup(peer, detach);
      await withRecoveryLock(navigator.locks, () =>
        peer && repairing ? repair(peer) : recover(peer, replacement),
      );
    } catch (cause) {
      peer?.reportFailure(cause);
      const nothing = !replacement && !repairing && (await nothingStarted(cause));
      let shown = cause;
      const gone =
        !nothing &&
        (await deviceRevokedHere(cause).catch((unchecked: unknown) => {
          // 失効かどうかを確かめられなかった。断られた理由を、キットのせいにはしない。
          shown = unchecked;
          return false;
        }));
      if (!disposed) {
        unstarted = nothing;
        deviceGone = gone;
        error = nothing
          ? notStartedError(cause, peer !== undefined)
          : gone
            ? ""
            : recoveryError(shown);
      }
    } finally {
      if (peer) window.opener = null;
      peer?.close();
      status = "";
      busy = false;
    }
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- the resume, the 4.7 receipt and the replacement share one browser lifetime
  async function recover(peer: RecoveryChannel | undefined, replacement: boolean) {
    if (disposed || peer?.signal.aborted) return;
    const db = new Connection({
      onBlocked: () => {
        status = storageBlockedMessage;
      },
    });
    let recipient: RecoveryBrowser | undefined;
    try {
      const wasm = await loadKitWasm();
      if (disposed || peer?.signal.aborted) return;
      recipient = await RecoveryBrowser.open(
        wasm,
        db,
        apiOrigin,
        peer !== undefined && !replacement,
        undefined,
        peer === undefined
          ? pageLifetime.signal
          : AbortSignal.any([pageLifetime.signal, peer.signal]),
      );
      status = "復旧端末を確認しています。";
      if (peer === undefined) {
        const resumed = await recipient.resumeRepair();
        if (resumed === "saved") {
          repairDone = true;
          done = true;
          return;
        }
        if (resumed === "unpublished") {
          repairPending = true;
          return;
        }
      }
      done = await recipient.completeIfRevoked();
      needsKit = !peer && !done;
      if (peer && replacement && done) {
        status =
          "キットのページのタブに戻り、そこに出る案内のとおりに進めてください。終わるまで、このタブも閉じないでください。";
        await publishReplacement(recipient, peer);
      } else if (peer && !replacement && !done) {
        await receiveRecovery(
          peer,
          recipient,
          (step) => {
            status = progress[step];
          },
          navigator.storage,
        );
        done = true;
      } else {
        peer?.send("failure", null);
      }
    } finally {
      recipient?.free();
      db.close();
    }
  }

  /** 復旧を終えたブラウザなら、続きの段から始める。保存を読めなければ、ふだんの最初の画面のまま。 */
  async function openFollowup() {
    const db = new Connection({
      onBlocked: () => {
        blocked = true;
      },
    });
    try {
      const found = await recoveryFollowup(db, apiOrigin);
      if (!disposed && !busy) recovered = found !== undefined;
    } catch {
      // 復旧の再開は、この読み取りが無くても選べる。
    } finally {
      blocked = false;
      db.close();
    }
  }

  function detach() {
    window.opener = null;
    replaceState(resolve("/recover"), {});
  }

  onMount(() => {
    if (window.top !== window) {
      framed = true;
      return;
    }
    const fragment = window.location.hash.slice(1);
    const replacement = fragment.startsWith("replace-");
    replacing = replacement;
    repairing = fragment.startsWith("repair-");
    const nonce = replacement
      ? fragment.slice("replace-".length)
      : repairing
        ? fragment.slice("repair-".length)
        : fragment;
    const opener: unknown = window.opener;
    if (opener && recoveryNonce(nonce)) {
      channel = new RecoveryChannel(window.opener as Window, kitOrigin, nonce);
      void run(channel, replacement);
    } else {
      window.opener = null;
      void openFollowup();
    }
    return () => {
      disposed = true;
      releaseHeld();
      pageLifetime.abort();
      channel?.send("failure", null);
      channel?.close();
    };
  });
</script>

<svelte:head>
  <title>端末の復旧 | Rime</title>
  <meta name="referrer" content="no-referrer" />
</svelte:head>

{#snippet kitPage()}
  <p>
    <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- dedicated kit origin -->
    <a class="button" href={kitOrigin}>復旧キットのページを開く</a>
  </p>
{/snippet}

<main>
  <h1>端末の復旧</h1>
  {#if busy || (blocked && !done)}
    <p class="notice" role="status">{blocked ? storageBlockedMessage : status}</p>
  {/if}
  {#if error}
    <p class="error" role="alert">{error}</p>
  {/if}
  {#if framed}
    <p class="error" role="alert">
      復旧ページは埋め込み表示では利用できません。新しいタブで開いてください。
    </p>
    <p>
      <a href={resolve("/recover")} target="_blank" rel="noopener noreferrer">復旧ページを開く</a>
    </p>
  {:else if repairPending && !busy && !done}
    <p class="warning" role="status">{REPAIR_UNCONFIRMED}</p>
    <div class="actions">
      <button type="button" onclick={() => run()}>確認し直す</button>
    </div>
  {:else if unconfirmed && !done}
    <p class="warning" role="status">{REPAIR_UNCONFIRMED}</p>
    {#if overdue}
      <p class="error" role="alert">{REPAIR_OVERDUE}</p>
    {/if}
    {#if stale}
      <p class="notice" role="status">{REPAIR_RECHECK}</p>
      <div class="actions">
        <button type="button" disabled={busy} onclick={() => void recheck()}>
          {REPAIR_RECHECK_ACTION}
        </button>
      </div>
    {:else}
      <div class="actions">
        <button type="button" disabled={busy} onclick={() => void confirmAgain()}>
          確認し直す
        </button>
      </div>
    {/if}
  {:else if repairCancelled}
    <p class="warning" role="status">{repairCancelledByKit(repairCancelled.retired)}</p>
  {:else if deviceGone && !busy}
    <!-- 済んだ段の後に失効したときも、これを先に言う（新しいキットの登録の途中など）。 -->
    <p role="alert">{REVOKED_HERE}</p>
    {@render kitPage()}
  {:else if done && !busy}
    {#if repairDone}
      <p class="success" role="status">{REPAIR_DONE}</p>
      <p><a class="button" href={resolve("/devices")}>端末一覧を開く</a></p>
    {:else if !replacing}
      <p class="success" role="status">このブラウザを復旧しました。</p>
    {:else if !error}
      <p class="success" role="status">
        新しいキットを登録しました。キットのページに戻り、「新しいキットを確認しました。」と出るまで待ってください。
      </p>
    {/if}
    <RecoverySteps />
  {:else if recovered && !busy}
    <RecoverySteps />
  {:else if unstarted && !busy}
    <p>{START_AGAIN}</p>
    {@render kitPage()}
  {:else if !busy}
    {#if needsKit}
      <p class="warning" role="status">
        使用したキットの失効を確認できませんでした。キットのページでファイルを選び、復旧を再開してください。
      </p>
    {:else}
      <p>使用したキットがすでに失効している場合は、このブラウザで復旧を再開できます。</p>
    {/if}
    <div class="actions">
      <button type="button" onclick={() => run()}>復旧を再開</button>
    </div>
    {#if tab && !needsKit}
      <!-- タブの文書が読み直されると、完了の表示は消える。復旧そのものはタブの保存に残るので、「端末」への道を残す。完了とは言わない（L73）。 -->
      <p>このブラウザの復旧がすでに終わっている場合は、端末一覧を開いてください。</p>
      <p><a class="button" href={resolve("/devices")}>端末一覧を開く</a></p>
    {/if}
    <p>
      <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- dedicated kit origin -->
      <a class="muted" href={kitOrigin}>復旧キットのページを開く</a>
    </p>
  {/if}
</main>

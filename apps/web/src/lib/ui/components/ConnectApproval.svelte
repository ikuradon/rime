<script lang="ts">
  // oxlint-disable import/max-dependencies, eslint/max-lines -- シートの中の承認の部品。見張り・送信・表示の部品と文言の import と、読み直しと表示の状態を一つに持つ
  // 接続のシートの中の承認（docs/ui-sheets.md 4.5。版 2 だけ）。シートが見せている bunker URI の secret の印と、
  // SW がこの端末の承認待ちの行に付けた印（`connectTag`）が同じ行だけを、ここに出す。印が無い・違う行は出さない
  // （上の帯と確認ページのまま）。判断はこの端末の承認待ちの箱に保存するだけで（`submitSharedChoice`。確認ページと
  // 同じ一つの道）、判断の記録・実行・アプリへの応答は SW が行う。結果の文は、確かめた権限ログとサーバの状態だけから出す。
  import type { JobOutcome } from "@rime/api-types";
  import { untrack } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import type { SharedSelection } from "../../signer/shared-proposal.ts";
  import type { PermissionTemplate } from "../../signer/templates.ts";
  import { SharedMailbox, type SharedApprovalRow } from "../../worker/shared-mailbox.ts";
  import type { Account } from "../account-flow.ts";
  import { NO_META } from "../client-meta.ts";
  import { templateCards } from "../confirm-view.ts";
  import { nextBound, isBound, type BoundJob, type ConnectResult } from "../connect-approval.ts";
  import { CONNECTED, type ConnectFlow } from "../connect-flow.svelte.ts";
  import {
    isOutcomeUnavailable,
    OUTCOME_UNAVAILABLE_NOTICE,
    submitSharedChoice,
  } from "../shared-choice.ts";
  import { approvalPageDiagnostics } from "../approval-diagnostics.ts";
  import { DecisionGuard } from "../decision-guard.svelte.ts";
  // B1: a save that did not settle in time has an unknown outcome (storage/stall.ts). The sheet's own mailbox
  // reads settle on the same timeout, so a stalled read neither verifies anything nor leaves the sheet waiting.
  import { isStorageStalled, settleOnStall } from "../../storage/index.ts";
  import {
    COMPLETED_RESULT_MS,
    READ_STALLED_NOTICE,
    SAVE_STALLED_NOTICE,
    within,
  } from "../storage-stall.ts";
  import {
    approvalOutcome,
    listenForSharedChanges,
    matchesApproval,
  } from "../shared-navigation.ts";
  import { showInlineApproval } from "../sheet/auto-navigation.svelte.ts";
  import Countdown from "./Countdown.svelte";
  import Steps, { type Step } from "./Steps.svelte";
  import TemplateChoice from "./TemplateChoice.svelte";
  import UnverifiedClient from "./UnverifiedClient.svelte";

  let {
    flow,
    account,
    secret,
    tag,
  }: { flow: ConnectFlow; account: Account; secret: string; tag: string } = $props();

  /** 出している要求（ジョブと fence）。行が無くなっても、終わりの状態を出すために覚えておく。 */
  let bound = $state<BoundJob>();
  /** その行（最後に読んだもの）。 */
  let row = $state<SharedApprovalRow>();
  /** サーバの状態が、この行の fence と期限に合うことを一度確かめた。確かめるまで要求を出さない。 */
  let verified = $state(false);
  /** 終わった要求の結果（次の要求が届くまで出す）。 */
  let ended = $state<
    | { kind: "completed"; result: ConnectResult }
    | { kind: "expired_with_response" }
    | { kind: "closed" }
  >();
  /** この画面の保存が、この要求の判断として保存された。 */
  let mine = $state(false);
  /** この画面の保存より先に、判断が保存されていた。 */
  let lost = $state(false);
  let template = $state<PermissionTemplate>("minimal");
  let submitting = $state(false);
  let failure = $state(false);
  // The server check before the save failed: nothing was written, the form stays usable.
  let outcomeUnavailable = $state(false);
  let saveStalled = $state(false);
  /** B1: the last read of this device's mailbox did not settle. A verified display is kept; nothing new is verified. */
  let readStalled = $state(false);
  /** B1 (t442 option 5): no decision before a readwrite of the main database is known to run (decision-guard). */
  let guard = $state<DecisionGuard>();
  const decisionsBlocked = $derived(guard?.blocked ?? true);
  const storageStalled = $derived(guard?.stalled ?? false);
  let now = $state(0);
  /** このシートで終わりまで出した要求。もう一度は出さない。 */
  const settled = new SvelteSet<string>();
  /**
   * サーバの状態と合わなかった行（job・fence・期限）。同じ行は二度と出さない（新しい fence・期限の行なら出しうる）。
   */
  const stale = new SvelteSet<string>();
  /** 出していた要求が、サーバの状態と合わなくなった（ここでは出せなくなった）。次の要求を出すか、終われば消す。 */
  let moved = $state(false);
  /** この画面が判断を保存した回数。保存の前に始めた読み取りの結果を、保存の後に当てない（t424 F2）。 */
  let saves = 0;

  const shown = $derived(bound !== undefined && verified ? row : undefined);
  const remaining = $derived(shown === undefined ? 0 : Math.max(0, shown.deadline - now));
  /** The save notice is drawn only in the actionable form (a ready request before its deadline). */
  const saveNoticeShown = $derived(saveStalled && shown?.phase === "ready" && remaining > 0);
  const meta = $derived(shown?.display.clientMetadata ?? NO_META);
  const cards = $derived(templateCards(shown?.display.requestedPermissions ?? null));
  const chosen = $derived(cards.find((card) => card.id === template));
  /** 接続できた（secret を使い切った）ら、この URI での次の要求は待たない。 */
  const waiting = $derived(
    shown === undefined && !(ended?.kind === "completed" && ended.result.kind === "connected"),
  );

  const shownJob = $derived(
    shown === undefined ? undefined : { job: shown.job, fence: shown.fence },
  );
  const shownKey = $derived(shownJob === undefined ? "" : `${shownJob.job}:${shownJob.fence}`);

  // 中に出している間だけ、上の帯はこの一件を数えない（閉じると部品が外れて、帯に戻る）。
  $effect(() => {
    if (shownKey === "") return;
    return untrack(() => (shownJob === undefined ? undefined : showInlineApproval(shownJob)));
  });

  $effect(() => {
    if (shownKey === "") return;
    now = untrack(() => account.api.now());
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") now = account.api.now();
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  });

  const staleKey = ({ job, fence, deadline }: SharedApprovalRow) => `${job}:${fence}:${deadline}`;

  function bind(next: SharedApprovalRow): void {
    bound = { job: next.job, fence: next.fence };
    row = next;
    verified = false;
    mine = false;
    lost = false;
    failure = false;
    outcomeUnavailable = false;
    // B1: a save notice belongs to the decision attempted on the previous request, never to this one.
    saveStalled = false;
    template = "minimal";
  }

  function unbind(): void {
    bound = undefined;
    row = undefined;
    verified = false;
    saveStalled = false;
  }

  /** 箱の行の段階の順。同じ要求（job・fence）の行は、この順にしか進まない（submitted・accepted から ready には戻らない）。 */
  const phaseRank = { ready: 0, submitted: 1, accepted: 2 } as const;

  /**
   * サーバの状態がこの行と合った: 出す（前の要求の終わりの文と、合わなくなった印は消す）。同じ要求について、もう
   * 先の段階（この画面の保存、保存に負けたときの読み直し、別の画面・端末の判断）を見ていたら、それより前の段階の
   * 読み取り（遅れて届いた ready など）では戻さない（t427）。
   */
  function confirm(current: SharedApprovalRow): void {
    const older =
      row !== undefined &&
      row.job === current.job &&
      row.fence === current.fence &&
      phaseRank[current.phase] < phaseRank[row.phase];
    if (!older) row = current;
    verified = true;
    ended = undefined;
    moved = false;
    now = account.api.now();
  }

  /**
   * サーバの状態が、この行の fence・期限と合わない（別の端末の確認し直しで fence が進んだなど）: 出すのをやめ、帯の
   * 除外も外す。同じ行はもう出さない（t424 F1）。
   */
  function drop(current: SharedApprovalRow): void {
    stale.add(staleKey(current));
    moved = verified;
    unbind();
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- one lifecycle owns the reads, the hints and the clock
  $effect(() => {
    const ids = { account: account.accountId, device: account.key.publicKey };
    const mailbox = new SharedMailbox(account.rt.db);
    const stop = new AbortController();
    let running = false;
    let again = false;
    let delay = 2000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // After the main database recovers, a read that starts from then on must succeed before a decision is offered.
    const decisions = new DecisionGuard(account.rt.db, approvalPageDiagnostics(), () => {
      void refresh();
    });
    guard = decisions;

    async function end(target: BoundJob, outcome: JobOutcome): Promise<boolean> {
      if (outcome.state === "completed") {
        // B1: the permission-log read behind the result is bounded; on a timeout (or a failure) only the
        // server-confirmed completion is stated (the "unknown" result), as the confirmation page does.
        const result = await within<ConnectResult>(
          flow.inlineResult(account, outcome, target, secret),
          COMPLETED_RESULT_MS,
          { kind: "unknown" },
        );
        stop.signal.throwIfAborted();
        ended = { kind: "completed", result };
      } else if (outcome.state === "expired_with_response" || outcome.state === "closed") {
        ended = { kind: outcome.state };
      } else return false;
      settled.add(target.job);
      moved = false;
      unbind();
      return true;
    }

    /** B1: the list settles on the interactive timeout (a stall rejects with `StorageStalledError`). */
    async function listRows(): Promise<SharedApprovalRow[]> {
      const rows = await settleOnStall(
        "mailbox-list",
        (signal) => mailbox.list(ids.account, ids.device, signal),
        stop.signal,
      );
      stop.signal.throwIfAborted();
      readStalled = false;
      return rows;
    }

    // oxlint-disable-next-line eslint/complexity -- the bound row, its outcome and the next row share one read
    async function read(): Promise<void> {
      const target = bound;
      const started = saves;
      let rows: SharedApprovalRow[] | undefined;
      if (target !== undefined) {
        // サーバの状態を先に読み、箱はその後に読む（箱の行がサーバの状態より古くならない）。
        const outcome = await approvalOutcome(account, target.job);
        stop.signal.throwIfAborted();
        if (bound !== target) return;
        if (await end(target, outcome)) return;
        rows = await listRows();
        // 読んでいる間に、この画面が判断を保存した: この読み取りは保存より前のもの。次の読み取りに任せる。
        if (bound !== target || saves !== started) return;
        const saved = rows.find(
          (candidate) =>
            candidate.job === target.job &&
            candidate.fence === target.fence &&
            isBound(candidate, ids.account, tag),
        );
        if (saved !== undefined && matchesApproval(saved, outcome)) {
          confirm(saved);
          return;
        }
        // 行が無くなった・別の fence の行に替わった・サーバの fence や期限と合わない。ここでは確かめられないので、
        // 帯と確認ページに戻す。
        if (saved === undefined) {
          moved = verified;
          unbind();
        } else drop(saved);
      }
      rows ??= await listRows();
      const next = nextBound(
        rows.filter((candidate) => !stale.has(staleKey(candidate))),
        ids.account,
        tag,
        account.api.now(),
        settled,
      );
      if (next === undefined) return;
      bind(next);
      const binding = bound;
      const outcome = await approvalOutcome(account, next.job);
      stop.signal.throwIfAborted();
      if (bound !== binding) return;
      if (await end({ job: next.job, fence: next.fence }, outcome)) return;
      if (matchesApproval(next, outcome)) confirm(next);
      else drop(next);
    }

    async function refresh(): Promise<void> {
      clearTimeout(timer);
      if (running) {
        again = true;
        return;
      }
      if (stop.signal.aborted || document.visibilityState !== "visible") return;
      running = true;
      const token = decisions.read();
      try {
        await read();
        decisions.confirmed(token);
        delay = bound === undefined ? 2000 : 5000;
      } catch (error) {
        // Only the notice changes: the last verified display (if any) stays, and the next refresh reads again.
        if (isStorageStalled(error) && !stop.signal.aborted) readStalled = true;
        delay = Math.min(delay + 5000, 15000);
      } finally {
        running = false;
        if (!stop.signal.aborted) {
          if (again) {
            again = false;
            void refresh();
          } else if (document.visibilityState === "visible")
            timer = setTimeout(() => {
              void refresh();
            }, delay);
        }
      }
    }
    const wake = (): void => {
      void refresh();
    };
    const stopChanges = listenForSharedChanges(account, wake);
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("pageshow", wake);
    // The read uses this component's state (`bound`); it must not become a dependency of this lifecycle.
    untrack(wake);
    const stopGuard = decisions.start();
    return () => {
      stopGuard();
      stop.abort();
      clearTimeout(timer);
      stopChanges();
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("pageshow", wake);
      // 次に開いたシートは、最初から確かめ直す。
      unbind();
    };
  });

  /**
   * The notice stays with the attempted decision until a save is confirmed, and only while that request is still the
   * bound one (t432: a late result of request A never speaks on request B).
   */
  function noteFailure(form: SharedApprovalRow, error: unknown): void {
    if (bound?.job !== form.job || bound.fence !== form.fence) return;
    if (isStorageStalled(error)) {
      // A stalled save has an unknown outcome; a stalled re-read after a refused save only verified nothing.
      if (error.mode === "readwrite") saveStalled = true;
      else readStalled = true;
    } else if (isOutcomeUnavailable(error)) outcomeUnavailable = true;
    else failure = true;
  }

  async function submit(selection: SharedSelection): Promise<void> {
    const form = shown;
    if (form?.phase !== "ready" || submitting || decisionsBlocked) return;
    failure = false;
    outcomeUnavailable = false;
    lost = false;
    submitting = true;
    try {
      const saved = await submitSharedChoice(
        account,
        form,
        selection,
        () => {
          saveStalled = false;
          saves += 1;
          mine = true;
          if (bound?.job === form.job && bound.fence === form.fence)
            row = { ...form, phase: "submitted" };
        },
        approvalPageDiagnostics(),
      );
      if (!saved) {
        // 保存されなかった。今の行を読み直し、先に判断が保存されていた（同じ要求が ready でない）ときだけ、そう言う。
        // B1: this read settles on the timeout too; a stall verifies nothing and leaves the form usable.
        const mailbox = new SharedMailbox(account.rt.db);
        const latest = await settleOnStall("mailbox-read", (signal) => mailbox.read(form, signal));
        if (bound?.job !== form.job || bound.fence !== form.fence) return;
        if (
          latest !== undefined &&
          latest.fence === form.fence &&
          latest.digest === form.digest &&
          latest.phase !== "ready" &&
          isBound(latest, account.accountId, tag)
        ) {
          row = latest;
          lost = true;
        }
      }
    } catch (error) {
      noteFailure(form, error);
    } finally {
      submitting = false;
    }
  }

  function steps(stage: "submitted" | "accepted", other: boolean): Step[] {
    return [
      {
        title: "選びました",
        detail:
          stage === "accepted" && other ? "判断が確定しています。" : "この端末に保存しました。",
        state: "done",
      },
      stage === "submitted"
        ? { title: "受け付けました", detail: "共有の確認を待っています。", state: "now" }
        : {
            title: "受け付けました",
            detail: other ? "別の端末で受け付けました。" : "判断を受け付けました。",
            state: "done",
          },
      {
        title: "完了",
        detail:
          stage === "accepted"
            ? "端末が処理を終えるのを待っています。途中で、確認し直しになることがあります。"
            : "アプリに応答したことを、サーバが確かめた状態です。",
        state: stage === "accepted" ? "now" : "todo",
      },
    ];
  }
</script>

{#if ended !== undefined}
  <div data-testid="inline-result">
    {#if ended.kind === "completed" && ended.result.kind === "connected"}
      <p class="success" role="status">{CONNECTED}</p>
    {:else if ended.kind === "completed" && ended.result.kind === "denied"}
      <p class="notice" role="status">この接続の要求は拒否されました。</p>
      {#if ended.result.unspent}
        <p class="muted">結果を確かめた時点では、この URI はまだ使える状態でした。</p>
      {/if}
    {:else if ended.kind === "completed"}
      <p class="success" role="status">処理済み</p>
      <p class="muted">結果は「接続アプリ」で確かめてください。</p>
    {:else if ended.kind === "expired_with_response"}
      <p class="warning" role="status">承認期限切れ</p>
      <p>依頼元のアプリから送り直してください。</p>
    {:else}
      <p class="notice" role="status">終了しました</p>
    {/if}
  </div>
{/if}

{#if shown !== undefined}
  <section class="card" aria-labelledby="inline-approval-title" data-testid="inline-approval">
    <h3 id="inline-approval-title">この URI からの接続の要求</h3>
    <p class="lead">この bunker URI を使った接続の要求が、この端末に届きました。</p>
    {#if remaining > 0 && shown.phase === "ready"}
      <Countdown {remaining} />
    {/if}
    <div class="card flat" role="group" aria-label="依頼したアプリ">
      <UnverifiedClient {meta} client={shown.client} open />
    </div>
    {#if lost}
      <p class="notice" role="status">
        先に判断が保存されていたため、この操作は保存されませんでした。
      </p>
    {/if}
    {#if (readStalled || storageStalled) && !saveNoticeShown}
      <!-- B1: the display below is the last verified one; the newer state could not be read. -->
      <p class="error" role="alert">{READ_STALLED_NOTICE}</p>
    {/if}
    {#if shown.phase === "ready" && remaining === 0}
      <p class="warning" role="status">受付期限を過ぎました。要求の状態を確認しています。</p>
    {:else if shown.phase === "submitted" || shown.phase === "accepted"}
      <Steps label="判断の進み具合" steps={steps(shown.phase, shown.other === true)} />
      {#if shown.phase === "submitted"}
        <p role="status">
          {mine
            ? "判断を保存しました。共有の確認を待っています。"
            : "この端末で判断が保存されています。共有の確認を待っています。"}
        </p>
      {:else}
        <p role="status">
          {shown.other === true ? "別の端末で受け付けました。" : "判断を受け付けました。"}
        </p>
      {/if}
      <p class="notice vio">
        処理が完了していない場合は、期限までにいずれかの端末で Rime を開いてください。
      </p>
      <p class="muted small">このシートを閉じても、保存した判断は取り消されません。</p>
    {:else}
      <div class="warning">
        <span class="note-title">名前とサイトは、アプリが自分で名乗った値です</span>
        確かめられていません。心当たりがなければ「拒否」を選んでください。
      </div>
      <TemplateChoice requested={shown.display.requestedPermissions} bind:template />
      {#if failure}
        <p class="error" role="alert">判断を保存できませんでした。もう一度お試しください。</p>
      {/if}
      {#if outcomeUnavailable}
        <p class="error" role="alert">{OUTCOME_UNAVAILABLE_NOTICE}</p>
      {/if}
      {#if saveNoticeShown}
        <p class="error" role="alert">{SAVE_STALLED_NOTICE}</p>
      {/if}
      <div class="actions stack">
        <button
          type="button"
          class="two"
          disabled={submitting || decisionsBlocked}
          onclick={() => submit({ action: "once", template })}
        >
          <span>つなぐ（{chosen?.label}）</span>
          <small>{chosen?.grants}</small>
        </button>
        <button
          type="button"
          class="danger"
          disabled={submitting || decisionsBlocked}
          onclick={() => submit({ action: "deny" })}
        >
          拒否
        </button>
      </div>
    {/if}
  </section>
{:else if waiting}
  {#if readStalled}
    <!-- B1: nothing was verified; the strip above and /confirm stay the way to approve. -->
    <p class="error" role="alert" data-testid="inline-read-stalled">{READ_STALLED_NOTICE}</p>
  {/if}
  {#if moved}
    <!-- サーバの状態がこの画面の要求と合わなくなったことだけを言う（どうなったかは、ここでは確かめていない）。 -->
    <p class="notice" role="status" data-testid="inline-moved">
      この要求は受付の状態が変わったため、ここでは出せなくなりました。承認待ちがあれば、上のリンクから確かめてください。
    </p>
  {/if}
  <p data-testid="inline-waiting">
    アプリに貼り付けたら、このシートを開いたままお待ちください。この URI
    からの接続の要求がこの端末に届くと、ここで承認できます。
  </p>
  <p class="muted small">
    別の端末が先に受け取った場合は、上の承認待ちのリンクから確かめてください。
  </p>
{/if}

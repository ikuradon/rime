<script module lang="ts">
  const NEXT_SETTLE_MS = 1000;
  /** After this many seconds the app may have stopped waiting (nostr-tools waits 30 s by default). */
  const APP_MAY_HAVE_LEFT_SEC = 30;
</script>

<script lang="ts">
  // oxlint-disable eslint/max-lines -- 一つの依頼の画面。待ち・フォーム・結果が同じ状態を使う
  // oxlint-disable import/max-dependencies -- 確認の部品。判断の入口と、表示の部品・文言の import がある
  import { resolve } from "$app/paths";
  import type { JobOutcome } from "@rime/api-types";
  import { untrack } from "svelte";
  import { WorkerDiagnostics } from "../../worker/diagnostics.ts";
  import { measureConfirmationRead } from "../confirmation-diagnostics.ts";
  import {
    approvalOutcome,
    endResult,
    type EndResult,
    listenForSharedChanges,
    matchesApproval,
    requestRecord,
    wakeApproval,
  } from "../shared-navigation.ts";
  import { isApiError } from "../../signer/jobs.ts";
  import {
    isOutcomeUnavailable,
    OUTCOME_UNAVAILABLE_NOTICE,
    submitSharedChoice,
  } from "../shared-choice.ts";
  import { SharedMailbox, type SharedApprovalRow } from "../../worker/shared-mailbox.ts";
  // B1: storage that never answers (docs in storage/stall.ts).
  import { isStorageStalled, settleOnStall } from "../../storage/index.ts";
  import { DecisionGuard } from "../decision-guard.svelte.ts";
  import {
    EXPIRY_CLASSIFY_MS,
    READ_STALLED_NOTICE,
    SAVE_STALLED_NOTICE,
    within,
  } from "../storage-stall.ts";
  import {
    requestExpiredNotice,
    validSelection,
    type SharedSelection,
  } from "../../signer/shared-proposal.ts";
  import { defaultTemplate, type PermissionTemplate } from "../../signer/templates.ts";
  import { isDecryption } from "../../sync/shared-wire.ts";
  import { clientUrl } from "../client-link.ts";
  import { NO_META } from "../client-meta.ts";
  import { confirmView, templateCards } from "../confirm-view.ts";
  import { alwaysConfirmKinds, kindLabel } from "../kinds.ts";
  import { takeOpened } from "../settle-form.ts";
  import { keepPage } from "../sheet/auto-navigation.svelte.ts";
  import type { Account } from "../account-flow.ts";
  import Countdown from "./Countdown.svelte";
  import Icon from "./Icon.svelte";
  import NextApproval from "./NextApproval.svelte";
  import OtherApprovals from "./OtherApprovals.svelte";
  import Steps, { type Step } from "./Steps.svelte";
  import TemplateChoice from "./TemplateChoice.svelte";
  import UnverifiedClient from "./UnverifiedClient.svelte";

  let { account, job }: { account: Account; job: string } = $props();
  let row = $state<SharedApprovalRow>();
  // The server does not know the request in the link (or it belongs to someone else).
  let unknown = $state(false);
  let phase = $state<"waiting" | "completed" | "expired_with_response" | "closed">("waiting");
  // completed のときの中身。undefined は「まだ確認できていない」。
  let result = $state<EndResult>();
  let ended: JobOutcome | undefined;
  let arrivedAt = $state<number>();
  let reconnected = $state(false);
  let settling = $state(untrack(() => takeOpened(job)));
  let peerWarningAccepted = $state(false);
  // 接続のテンプレート。既定は基本（付与はこの選択だけ。カードの中身は templateCards が定義から作る）。
  let template = $state<PermissionTemplate>(defaultTemplate);
  let submitting = $state(false);
  let failure = $state(false);
  // The server check before the save failed: nothing was written, the form stays usable.
  let outcomeUnavailable = $state(false);
  // B1: the saving of a decision could not be confirmed / the mailbox could not be read in time.
  let saveStalled = $state(false);
  let readStalled = $state(false);
  // B1 (t442 option 5): no decision before a readwrite of the main database is known to run (decision-guard).
  let guard = $state<DecisionGuard>();
  const decisionsBlocked = $derived(settling || (guard?.blocked ?? true));
  const storageStalled = $derived(guard?.stalled ?? false);
  let now = $state(0);
  const diagnostics = $derived(new WorkerDiagnostics(account.rt.db));
  const displayedStage = $derived(
    phase === "waiting"
      ? (row?.phase ?? "checking")
      : result === "signature_expired"
        ? result
        : phase,
  );
  $effect(() => {
    diagnostics.local("confirmation-stage", { job, result: displayedStage });
  });

  const deadline = $derived(row?.deadline);
  const remaining = $derived(deadline === undefined ? 0 : Math.max(0, deadline - now));

  $effect(() => {
    if (deadline === undefined) return;
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") now = account.api.now();
    }, 1000);
    return () => clearInterval(timer);
  });

  // 前面に戻っても、判断がまだで期限のある依頼と、判断を送っている依頼から、別の依頼へ移らない（t541）。読んでいた
  // 画面が似た画面に入れ替わると、別の依頼を承認してしまう。読み直しに失敗している間（row が無い）も残る。
  let lastDeadline: number | undefined;
  $effect(() =>
    keepPage(
      () =>
        phase === "waiting" &&
        !unknown &&
        (submitting ||
          (row !== undefined && row.phase !== "ready") ||
          lastDeadline === undefined ||
          account.api.now() < lastDeadline),
    ),
  );

  // 自分では押していないのに開いた依頼は、フォームを初めて出してから少しの間、判断のボタンを止める。
  const formReady = $derived(row?.phase === "ready");
  $effect(() => {
    if (!settling || !formReady) return;
    const timer = setTimeout(() => {
      settling = false;
    }, NEXT_SETTLE_MS);
    return () => clearTimeout(timer);
  });

  // 経過時間の起点。ログの読みは判断の入口を待たせない。読みは一つだけにし、本当に終わるまで次を始めない
  // （ログの読みは書くこともあり、止まっている保存の後ろに書込みを積まない）。
  // 聞き直し（fence が変わる）ごとに一度読む。
  let asking = false;
  let learned: number | undefined;
  async function learnRecord(fence: number): Promise<void> {
    if (learned === fence || asking) return;
    asking = true;
    try {
      const record = await requestRecord(account, job, fence);
      arrivedAt = record.arrivedAt ?? arrivedAt;
      reconnected = record.reconnected ?? false;
      if (record.reconnected !== undefined) learned = fence;
    } catch {
      // 経過時間を出さないだけ。次の読みでもう一度試す。
    } finally {
      asking = false;
    }
  }
  const age = $derived(
    arrivedAt === undefined ? undefined : Math.max(0, Math.floor(now - arrivedAt)),
  );
  const mayHaveLeft = $derived(
    row?.phase === "ready" && remaining > 0 && age !== undefined && age > APP_MAY_HAVE_LEFT_SEC,
  );

  // 結果の読みも一つだけ。待つのをやめた後で終わった読みの結果も使い、分かった結果は消さない。
  let resultRead: Promise<void> | undefined;
  async function readResult(outcome: JobOutcome, log: WorkerDiagnostics): Promise<void> {
    try {
      const found = await endResult(account, outcome, log);
      result = found ?? result;
    } catch {
      // 確認できていないまま。次の読みでもう一度試す。
    } finally {
      resultRead = undefined;
    }
  }
  function classify(outcome: JobOutcome, log: WorkerDiagnostics): Promise<void> {
    resultRead ??= readResult(outcome, log);
    return within(resultRead, EXPIRY_CLASSIFY_MS, void 0);
  }

  // 結果をまだ確認できていなければ、読み直す。
  $effect(() => {
    if (phase !== "completed" || result !== undefined) return;
    const timer = setInterval(() => {
      if (ended === undefined || document.visibilityState !== "visible") return;
      void classify(ended, diagnostics);
    }, EXPIRY_CLASSIFY_MS);
    return () => clearInterval(timer);
  });

  // oxlint-disable-next-line eslint/max-lines-per-function -- one lifecycle owns the listeners, polling and cancellation
  $effect(() => {
    const ids = { account: account.accountId, device: account.key.publicKey, job };
    const mailbox = new SharedMailbox(account.rt.db);
    const signal = new AbortController();
    let started = false;
    let running = false;
    let again = false;
    let suppressed = 0;
    let delay = 5000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // After the main database recovers, a read that starts from then on must succeed before a decision is offered.
    const decisions = new DecisionGuard(account.rt.db, diagnostics, () => {
      if (running) again = true;
      else void refresh();
    });
    guard = decisions;
    // oxlint-disable-next-line eslint/max-lines-per-function -- one read of the server and the mailbox, with its guard token
    async function refresh(): Promise<void> {
      clearTimeout(timer);
      if (running) {
        diagnostics.local("confirmation-refresh-suppressed", { job: ids.job, count: ++suppressed });
        return;
      }
      if (signal.signal.aborted || document.visibilityState !== "visible") return;
      suppressed = 0;
      running = true;
      const token = decisions.read();
      try {
        const outcome = await approvalOutcome(account, ids.job, diagnostics);
        signal.signal.throwIfAborted();
        if (
          outcome.state === "completed" ||
          outcome.state === "expired_with_response" ||
          outcome.state === "closed"
        ) {
          await showEnd(outcome, outcome.state, signal.signal);
          // The server's end is the current state: no form is left to enable.
          decisions.confirmed(token);
          return;
        }
        unknown = false;
        // Opened before any device took the request: start it here once instead of waiting for the server's next push.
        if (!started && outcome.state === "open" && outcome.lease_expires_at === undefined) {
          started = true;
          void wakeApproval({ type: "approval.resume", account: ids.account, job: ids.job });
        }
        const saved = await measureConfirmationRead(diagnostics, ids.job, "mailbox", () =>
          settleOnStall("mailbox-read", (read) => mailbox.read(ids, read), signal.signal),
        );
        signal.signal.throwIfAborted();
        readStalled = false;
        // A reopened page can still explain an expired form if the same fence is on record.
        const current = saved !== undefined && matchesApproval(saved, outcome) ? saved : undefined;
        if (current?.fence !== row?.fence) {
          peerWarningAccepted = false;
          template = defaultTemplate;
        }
        now = account.api.now();
        row = current;
        lastDeadline = current?.deadline ?? lastDeadline;
        if (current !== undefined) untrack(() => void learnRecord(current.fence));
        // A late commit of a stalled save shows as submitted: the notice is answered.
        if (current !== undefined && current.phase !== "ready") saveStalled = false;
        decisions.confirmed(token);
        delay = 5000;
      } catch (error) {
        if (isStorageStalled(error) && !signal.signal.aborted) readStalled = true;
        unknown = isApiError(error, "not_found") || isApiError(error, "forbidden");
        delay = Math.min(delay + 5000, 15000);
        if (!signal.signal.aborted) row = undefined;
      } finally {
        running = false;
        const rerun = again;
        again = false;
        if (!signal.signal.aborted && phase === "waiting" && document.visibilityState === "visible")
          timer = setTimeout(
            () => {
              void refresh();
            },
            rerun ? 0 : delay,
          );
      }
    }
    const wake = () => {
      now = account.api.now();
      void refresh();
    };
    const stopChanges = listenForSharedChanges(account, wake, ids.job);
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("pageshow", wake);
    wake();
    const stopGuard = decisions.start();
    return () => {
      stopGuard();
      signal.abort();
      clearTimeout(timer);
      stopChanges();
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("pageshow", wake);
    };
  });

  /**
   * B1: the server-verified end does not need the mailbox, so a storage stall cannot hide it. Telling approval
   * from refusal reads the local ledger: bounded, and the server's state stands if it cannot finish.
   */
  async function showEnd(
    outcome: JobOutcome,
    state: "completed" | "expired_with_response" | "closed",
    signal: AbortSignal,
  ): Promise<void> {
    row = undefined;
    readStalled = false;
    if (state === "completed") await classify(outcome, diagnostics);
    signal.throwIfAborted();
    ended = outcome;
    phase = state;
  }

  async function submit(selection: SharedSelection): Promise<void> {
    const form = row;
    if (form?.phase !== "ready" || submitting || decisionsBlocked) return;
    failure = false;
    outcomeUnavailable = false;
    // The save notice belongs to the attempted decision: only a confirmed save or a non-ready row answers it.
    submitting = true;
    try {
      await submitSharedChoice(
        account,
        form,
        selection,
        () => {
          saveStalled = false;
          row = { ...form, phase: "submitted" };
        },
        diagnostics,
      );
    } catch (error) {
      // A stalled save has an unknown outcome. A retry is a success if this same choice is stored by then, and is
      // refused if another one is.
      if (isStorageStalled(error)) saveStalled = true;
      else if (isOutcomeUnavailable(error)) outcomeUnavailable = true;
      else failure = true;
    } finally {
      submitting = false;
    }
  }

  const always = $derived<SharedSelection>({
    action: "always",
    ...(peerWarningAccepted ? { peerWarningAccepted: true } : {}),
  });

  // 表示だけの導出。「今後自動」を出すか・押せるかは、これまでと同じ validSelection で決める。
  const view = $derived(row === undefined ? undefined : confirmView(row.display));
  const meta = $derived(row?.display.clientMetadata ?? NO_META);
  const cards = $derived(templateCards(row?.display.requestedPermissions ?? null));
  const chosen = $derived(cards.find((card) => card.id === template));
  // 相手の確認（チェック）を済ませれば選べるか。選べるなら、チェックが済むまでは押せない形で出す。
  const alwaysOffered = $derived(
    row !== undefined &&
      validSelection(row.display, { action: "always", peerWarningAccepted: true }),
  );
  const alwaysAllowed = $derived(row !== undefined && validSelection(row.display, always));

  function steps(stage: "submitted" | "accepted", other: boolean): Step[] {
    return [
      // 「この端末」と言うのは、この端末からの送信を確かめられたときだけ（送信済み、または自分の判断が採用された）。
      // 別の端末で採用された場合は、端末を言わずに判断が確定したことを伝える。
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

{#if phase === "waiting"}
  <OtherApprovals {job} />
{/if}
<h1>{view?.title ?? "要求の確認"}</h1>
{#if phase === "completed" && result === "signature_expired"}
  <p class="warning" role="status">{requestExpiredNotice}</p>
{:else if phase === "completed" && (result === "automatic" || result === "refused")}
  <p class="notice" role="status">
    {result === "automatic"
      ? "Rime が保存済みの許可で自動処理しました"
      : "Rime が自動で断りました。アプリにはエラーを返しました"}
  </p>
{:else if phase === "completed" && result === "replayed"}
  <p class="notice" role="status">前と同じ要求だったので、前と同じ応答を送りました</p>
{:else if phase === "completed"}
  <!-- 失敗は、誰にも聞かずに処理した依頼でも起きる。結果を確かめるまでは、誰かが選んだとも言えない。 -->
  {#if result === "approved" || result === "denied"}
    <section class="card">
      <Steps
        label="判断の進み具合"
        steps={[
          { title: "選びました", detail: "判断が確定しています。", state: "done" },
          { title: "受け付けました", detail: "判断が確定しました。", state: "done" },
          { title: "完了", detail: "アプリへの応答を、サーバが確かめました。", state: "done" },
        ]}
      />
    </section>
  {/if}
  {#if result === "approved"}
    <p class="success" role="status">承認しました</p>
  {:else if result === "denied"}
    <p class="notice" role="status">拒否しました</p>
  {:else if result === "failed"}
    <p class="warning" role="status">完了できず、アプリにはエラーを返しました</p>
  {:else}
    <p class="notice" role="status">承認か拒否かは、まだ確認できていません</p>
  {/if}
{:else if phase === "expired_with_response"}
  <p class="warning" role="status">期限切れ</p>
  <p>依頼元のアプリから送り直してください。</p>
{:else if phase === "closed"}
  <p class="notice" role="status">終了しました</p>
{:else if unknown}
  <p class="notice" role="status">
    この要求は見つかりません。終わってから時間がたったか、このアカウントの要求ではありません。
  </p>
{:else if row === undefined || view === undefined}
  <p role="status">要求の状態を確認しています。</p>
{:else}
  {#if remaining > 0}
    <Countdown {remaining} />
  {/if}
  {#if row.phase === "ready"}
    <!-- 読めるまで空けておき、後からボタンを動かさない。 -->
    <p class="muted small" data-testid="request-age">
      {#if age === undefined}
        &nbsp;
      {:else}
        依頼が Rime に届いてから {age < 60 ? `${age} 秒` : `${Math.floor(age / 60)} 分`}
      {/if}
    </p>
  {/if}
  {#if row.phase === "ready" && remaining > 0}
    <!-- どちらも幅 320px で一行に収まる長さ。後から替わっても、ボタンは動かない。 -->
    <p class="muted small" data-testid="buttons-below">
      {reconnected
        ? "アプリのつなぎ直しで、聞き直しています。"
        : "操作のボタンは、内容の下にあります。"}
    </p>
  {/if}
  {#if view.lead !== ""}<p class="lead">{view.lead}</p>{/if}
  <section class="card flat" aria-label="依頼したアプリ">
    <UnverifiedClient {meta} client={row.client} open={row.display.method === "connect"} />
  </section>
  {#if row.display.method !== "connect"}
    <section class="card" aria-label="要求の内容">
      {#if view.chips.length > 0}
        <div class="legend">
          {#each view.chips as chip (chip.text)}
            <span class={`chip ${chip.tone}`}>{chip.text}</span>
          {/each}
        </div>
      {/if}
      {#if row.display.summary}
        <p class="muted small">{row.display.method} · {row.display.summary}</p>
      {:else}
        <p class="muted small">{row.display.method}</p>
      {/if}
      {#if row.display.peer}
        <p class="muted small">相手の鍵</p>
        <p class="keybox">{row.display.peer}</p>
      {/if}
    </section>
  {/if}
  {#if remaining === 0 && row.phase === "ready"}
    <p class="warning" role="status">受付期限を過ぎました。要求の状態を確認しています。</p>
  {:else if row.phase === "submitted" || row.phase === "accepted"}
    <section class="card" aria-label="判断の進み具合">
      <Steps label="判断の進み具合" steps={steps(row.phase, row.other === true)} />
    </section>
    {#if row.phase === "submitted"}
      <p role="status">判断を保存しました。共有の確認を待っています。</p>
    {:else}
      <p role="status">{row.other ? "別の端末で受け付けました。" : "判断を受け付けました。"}</p>
    {/if}
  {:else if row.display.method === "connect"}
    <div class="warning">
      <span class="note-title">名前とサイトは、アプリが自分で名乗った値です</span>
      確かめられていません。心当たりがなければ「拒否」を選んでください。
    </div>
    <TemplateChoice requested={row.display.requestedPermissions} bind:template />
  {:else}
    {#if view.alwaysConfirm}
      <h2 class="section">いつも毎回確認する種類</h2>
      <p class="muted small">
        この種類は、安全のため<strong>いつも毎回確認</strong>します。「今後自動」にはできません。
      </p>
      <ul class="list" aria-label="いつも毎回確認する種類の一覧">
        {#each alwaysConfirmKinds() as kind (kind)}
          <li><span class="tx"><b>{kindLabel(kind)}</b></span></li>
        {/each}
      </ul>
    {/if}
    {#if view.burst}
      <p class="warning">
        <span class="note-title">短時間に同じ種類の署名が続いています</span>
        1 分ほどでいつもの自動に戻ります。
      </p>
    {/if}
    {#if view.warning === "other"}
      <div class="strong" role="group" aria-labelledby="peer-warning">
        <p class="hd" id="peer-warning">
          <Icon name="warn" />「今後自動」は慎重に
        </p>
        <p>
          今後自動にすると、<strong>
            この相手とのやりとりの内容が、確認なしでこのアプリに渡る
          </strong>ことがあります。DM の中身をアプリが読めるようになります。
        </p>
        <p>対象は、このアプリ・このメソッド・この相手だけです。</p>
        <label class="check">
          <input type="checkbox" bind:checked={peerWarningAccepted} />
          この相手との内容がアプリに渡り得ることを確認しました。
        </label>
      </div>
    {:else if view.warning === "self-decrypt"}
      <div class="strong" role="group" aria-labelledby="decrypt-warning">
        <p class="hd" id="decrypt-warning">
          <Icon name="warn" />復号は、強めの警告です
        </p>
        <p>
          今後自動を選ぶと、このアプリに他の自分宛てのデータも渡り得ます。Rime
          は、復号を許す範囲を、データごとには絞れないためです。
        </p>
      </div>
    {/if}
    {#if isDecryption(row.display.method) && row.display.recipient !== "self"}
      <p class="muted small" data-testid="dm-hint">
        DM は、相手ごとに確認します。信頼する DM のアプリなら、<a
          href={resolve(clientUrl(row.client))}
        >
          このアプリの画面
        </a>の「DM をすべて読む」で、まとめて許可できます。
      </p>
    {/if}
  {/if}
  <!-- 再送の案内と保存の失敗は、操作の帯の手前に置く（帯が本文に重ならない）。 -->
  {#if row.phase !== "ready"}
    <p class="notice vio">
      処理が完了していない場合は、期限までにいずれかの端末で Rime を開いてください。
    </p>
  {/if}
  <!-- 二つの文は同じ場所に重ねて置き、切り替えてもボタンが動かないようにする。 -->
  <div class="stacked">
    <p class="muted small" class:hidden={mayHaveLeft}>
      依頼元が先に時間切れになった場合、承認後に依頼元で同じ操作を送り直してください。
    </p>
    <p class="warning" role={mayHaveLeft ? "status" : undefined} class:hidden={!mayHaveLeft}>
      アプリは、もう応答を待つのをやめているかもしれません。承認はまだできます。承認してもアプリで何も起きないときは、アプリで同じ操作をもう一度してください。
    </p>
  </div>
  {#if failure}
    <p class="error" role="alert">判断を保存できませんでした。もう一度お試しください。</p>
  {/if}
  {#if outcomeUnavailable}
    <p class="error" role="alert">{OUTCOME_UNAVAILABLE_NOTICE}</p>
  {/if}
  {#if saveStalled}
    <p class="error" role="alert">{SAVE_STALLED_NOTICE}</p>
  {/if}
  {#if row.phase === "ready" && remaining > 0}
    {#if row.display.method !== "connect"}
      <h2 class="section">どうしますか</h2>
      <ul class="list">
        <li>
          <span class="tx">
            <b>今回だけ</b>
            <span>
              この 1 回だけ許可します。{view.burst
                ? "続いている間は、また確認します。"
                : "次に頼まれたら、また確認します。"}
            </span>
          </span>
        </li>
        {#if alwaysOffered}
          <li>
            <span class="tx">
              <b>今後自動</b>
              <span>
                {view.alwaysNote}、これからは確認なしで許可します。ほかの種類は、今までどおり確認します。あとから取り消せます。
              </span>
            </span>
          </li>
        {/if}
        <li>
          <span class="tx">
            <b>拒否</b>
            <span>許可しません。アプリにはエラーが返ります。</span>
          </span>
        </li>
      </ul>
    {/if}
    <div class="actionbar">
      <div class="stack">
        {#if row.display.method === "connect"}
          <button
            type="button"
            class="two"
            disabled={submitting || decisionsBlocked}
            onclick={() => submit({ action: "once", template })}
          >
            <span>つなぐ（{chosen?.label}）</span>
            <small>{chosen?.grants}</small>
          </button>
        {:else}
          <button
            type="button"
            disabled={submitting || decisionsBlocked}
            onclick={() => submit({ action: "once" })}
          >
            今回だけ
          </button>
          {#if alwaysOffered}
            <button
              type="button"
              class="violet two"
              disabled={submitting || decisionsBlocked || !alwaysAllowed}
              onclick={() => submit(always)}
            >
              <span>今後自動</span>
              <small>
                {alwaysAllowed
                  ? `${view.alwaysNote}・あとで取り消せます`
                  : "上のチェックを入れると選べます"}
              </small>
            </button>
          {/if}
        {/if}
        <button
          type="button"
          class="danger"
          disabled={submitting || decisionsBlocked}
          onclick={() => submit({ action: "deny" })}
        >
          拒否
        </button>
      </div>
    </div>
  {/if}
{/if}
{#if failure && row === undefined}
  <p class="error" role="alert">判断を保存できませんでした。もう一度お試しください。</p>
{/if}
{#if outcomeUnavailable && row === undefined}
  <p class="error" role="alert">{OUTCOME_UNAVAILABLE_NOTICE}</p>
{/if}
{#if (saveStalled && row === undefined) || ((readStalled || storageStalled) && !saveStalled)}
  <p class="error" role="alert">{saveStalled ? SAVE_STALLED_NOTICE : READ_STALLED_NOTICE}</p>
{/if}
{#if phase !== "waiting"}
  <NextApproval {account} {job} />
{/if}
<p><a href={resolve("/")}>ホームへ</a></p>

<style>
  .stacked {
    display: grid;
  }
  .stacked > * {
    grid-area: 1 / 1;
  }
  .hidden {
    visibility: hidden;
  }
</style>

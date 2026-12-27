<script lang="ts">
  // oxlint-disable import/max-dependencies, eslint/max-lines -- アプリの一覧の配線の入口。操作ごとの部品と文言の import と、縮小・切断の状態がある
  import { onDestroy, untrack } from "svelte";
  import { SvelteMap } from "svelte/reactivity";
  import { listenAccount } from "../../lib/ui/account-channel.ts";
  import { app } from "../../lib/ui/app.svelte.ts";
  import { namingNewerRules, openPermissionLog } from "../../lib/sync/index.ts";
  import { isDecryption } from "../../lib/sync/shared-wire.ts";
  import { LogoutStopped, type PendingLogout } from "../../lib/ui/client-logout.ts";
  import { ClientDeferred, PermissionLogStopped } from "../../lib/ui/client-settings.ts";
  import { CancelPending, type ClientRow, type ClientSettings } from "../../lib/ui/clients.ts";
  import {
    approvalFailureText,
    BASIS_STALE,
    DISCARD_KEPT,
    LEGACY_IN_FLIGHT,
    NEWER_COPY,
    SAVE_UNKNOWN,
    savedNote,
    STORAGE_UNREADABLE,
  } from "../../lib/ui/client-approval-text.ts";
  import { NO_META } from "../../lib/ui/client-meta.ts";
  import {
    markedInMirror,
    MarksUnreadable,
    MarkUnwritable,
    OnceRefused,
    readMarks,
    type MarkOutcome,
    type MarkView,
  } from "../../lib/ui/client-once.ts";
  import {
    clientBasis,
    clientGateStatus,
    clientLocksAvailable,
    clientSectionIsLocal,
    recheckClient,
    resumeClientMark,
    withClientResumes,
    withClientSection,
    type ClientBasis,
  } from "../../lib/ui/client-send-gate.ts";
  import {
    NarrowedOnly,
    settledFailure,
    SingleUnsettled,
    type NarrowResult,
  } from "../../lib/ui/client-permissions.ts";
  import {
    CLIENT_PARAM,
    clientEnv,
    clientPrefix,
    clientQuestions,
    leaveWanted,
    MARK_CHECK_UNSAVED,
    MARK_LATER_UNSENT,
    MARK_LOGOUT_UNSENT,
    MARK_NOT_STARTED,
    MARK_OUTCOME_TEXT,
    noticeKey,
    ONCE_TEXT,
    pendingGuard,
    placeOf,
    questionStage,
    resumable as resumableNotice,
    savingText,
    sendGuard,
    type NarrowingEntry,
    type NarrowingPhase,
    type ResumableNotice,
  } from "../../lib/ui/client-sheets.ts";
  import {
    clientStatus,
    kindSwitches,
    lastUsedText,
    type CryptoGrant,
    keepsPeerDecryption,
    kindShortName,
    largeRanges,
    type RangeSummary,
  } from "../../lib/ui/client-view.ts";
  import ClientDetailSheet from "../../lib/ui/components/ClientDetailSheet.svelte";
  import ClientNotices from "../../lib/ui/components/ClientNotices.svelte";
  import Icon from "../../lib/ui/components/Icon.svelte";
  import UnverifiedClient from "../../lib/ui/components/UnverifiedClient.svelte";
  import { alwaysConfirmKinds, kindLabel, kindName } from "../../lib/ui/kinds.ts";
  import { describeError, failureCode } from "../../lib/ui/messages.ts";
  import { describePermissions } from "../../lib/ui/permissions.ts";
  import { expandTemplate, type PermissionTemplate } from "../../lib/signer/templates.ts";
  import type { Permissions } from "../../lib/policy/index.ts";
  import type { CancelReason, PendingApproval } from "../../lib/ui/client-pending.ts";
  import { ProvisionalUnknown, RESUMABLE } from "../../lib/ui/client-reapproval.ts";
  import { reduces } from "../../lib/ui/kind-grants.ts";
  import ConnectPanel from "../../lib/ui/components/ConnectPanel.svelte";
  import ConnectResults from "../../lib/ui/components/ConnectResults.svelte";
  import NotReady from "../../lib/ui/components/NotReady.svelte";
  import Starting from "../../lib/ui/components/Starting.svelte";
  import { createConnectFlow } from "../../lib/ui/connect-flow.svelte.ts";
  import { OLD_BELOW, READ_STALLED_NOTICE, tellStall } from "../../lib/ui/storage-stall.ts";
  import { afterStartup } from "../../lib/ui/sheet/availability.ts";
  import {
    createSheetController,
    type Availability,
    type SheetGuard,
  } from "../../lib/ui/sheet/controller.svelte.ts";
  import type { SheetTarget } from "../../lib/ui/sheet/sheet-url.ts";

  // 接続のシート（`/clients?sheet=connect`。古い URL の `/connect` もここへ置き換わる。docs/ui-sheets.md 3.5）。
  // 接続の状態と送信はページが持ち、シートを閉じても結果はこの一覧の上に出る（6.1 の UI-S3）。
  // 接続アプリの詳細のシート（`/clients?sheet=client&c=<先頭 16 桁>`。docs/ui-s6-plan.md 1 章、UI-S6b）。操作の様子と
  // 走っている処理はページが持ち、シートは表示と呼び出しだけ。開いたら完全な鍵（`boundClient`）で束ねる（1.5）。
  const connectFlow = createConnectFlow();
  const sheets = createSheetController({
    path: "/clients",
    kinds: { connect: {}, client: { params: { c: CLIENT_PARAM } } },
    guard: () => {
      const open = sheets.sheet?.kind;
      if (open === "connect") return connectFlow.guard;
      return open === "client" ? clientGuard : null;
    },
    available: availability,
    // 文書を離れる遷移の確かめ（試験用のビルドだけ）: シートの開閉に依らず、`UNSAVED`・`SAVE_UNKNOWN` の続けられる
    // 通知がある間（docs/ui-s6-plan.md 3 章）。
    leave: () => leaveWanted([...narrowings.values(), ...earlier.values()]),
    working: () =>
      inFlight !== undefined ||
      editing !== undefined ||
      connectFlow.sending ||
      connectFlow.scanning ||
      connectFlow.bunker !== "",
  });

  let rows = $state.raw<ClientRow[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let notice = $state("");
  /**
   * 文の起点（docs/ui-s6-plan.md 1.4）。`run()` の `done`・`showFailure` が書いた文だけが、その操作の対象のアプリを持つ
   * （undefined は全体の文で、いつも一覧の上）。置き場所は `placeOf` で決める。
   */
  let noticeFrom = $state<string>();
  let errorFrom = $state<string>();
  let busy = $state(false);
  let queuedResume = $state<string>();
  /** 利用者の操作の送信中（G-send。一覧の更新の `busy` では立てない。docs/ui-s6-plan.md 2.1）。 */
  let inFlight = $state<{ client: string; seq: number }>();
  let sendSeq = 0;
  let ending = $state<string>();
  const stopped = new SvelteMap<string, string>();
  /** 開いているシートのアプリ（完全な鍵。1.5）。 */
  let boundClient = $state<string>();
  /** 開いている間に一覧から消えたとき、ガードが外れるまで出しておく最後の行（3.3）。 */
  let lastShown = $state.raw<ClientRow>();
  /**
   * 結果不明の印（docs/ui-s6-plan.md 2.3 の 2）の文と「確かめる」「前の操作を続ける」。アプリごと（`ALL_MARKS` は
   * 印を読めない＝アカウントのすべての対象）。
   */
  const markNotes = new SvelteMap<
    string,
    { text: string; check?: true; resend?: MarkView; warning?: true }
  >();
  const ALL_MARKS = "*";
  let readSequence = 0;
  let disposed = false;
  onDestroy(() => {
    disposed = true;
    readSequence += 1;
  });
  const rowBasis = new WeakMap<ClientRow, ClientBasis>();
  const DEFERRED = "前の操作は保留中です。もう一度続けられます。";
  const BUSY_TARGET =
    "この対象の操作または確認が進行中です。終わってから、もう一度お試しください。";
  const deferredText = { local: ONCE_TEXT.running, other: BUSY_TARGET, stale: BASIS_STALE };
  const MIXED_VERSION =
    "複数の画面でこの操作を一回ずつ進めるには、この版以降の画面だけを開いてください。以前の画面が開いている場合は閉じて、開き直してください。";
  // 開いたフォームは、利用者に見せた行の世代に束縛する。
  let editing = $state<
    | {
        client: string;
        kind: "unblock" | "reauthorize";
        generation: number;
        /** 開始の要求の期限の基準 B（R3。フォームを開いたときの一覧の応答から。開いているあいだは更新しない）。 */
        basis: number;
        listed: ClientBasis | undefined;
        /** 承認し直しのフォームを開いたときの行（権限と接続の位置の照合、減らす編集の判定に使う）。 */
        row?: ClientRow;
      }
    | undefined
  >();
  /**
   * 2 段の縮小（取り消し → 残す許可の承認し直し）の様子（N2）。アプリごと。「この操作の結果」を、自分の操作と再開の
   * 結果と、手元の操作（operationId・provisionalSeq）の照合（`reapprovalOutcome`）から決め、検証できたことだけを言う
   * （設計 5.1.1 の表。「止まった」は R1 の証拠があるときだけ）。
   * 「この許可の今の効力」は通知では言わず、一覧（検証済みのスナップショット）の値だけで示す（L73）。保存が無いことは、
   * 停止の根拠にしない。
   * narrowing: 操作中。revoked: 残す許可が無く、取り消しだけ。ほかは `ReapprovalState`。
   * 続けられる様子（paused・unconfirmed・cancelling・expired）は、開き直したページでも保存から復元し、ほかのアプリの
   * 操作では消さない（M3）。`reason` は cancel の段階の理由、`residue` は古い写しが残り得ること、`detail` は未確定の理由。
   * 一覧の取得の失敗では変えず、「確かめられない」として別に出す（`listFailed`）。
   */
  const narrowings = new SvelteMap<string, NarrowingEntry>();
  /**
   * 同じアプリで次の 2 段の縮小を始めたときに、まだ続けられる前の操作（取り消しの途中・未確定）の様子と手元の写し
   * （操作ごと。operationId → アプリと様子）。保存に写しを書けなかった操作も、次の操作で失わずに、照合と取り消しを
   * 続ける（設計 5.1.1 の R5 の保存の失敗）。言い切った結果（確かめた・確かめられない）は、次の操作で消す。
   * 単段の操作（kind の ON・block の解除・広げる編集）の、続けられる様子と手元の写しも、ここに操作ごとに持つ
   * （narrowedAt を持たない。PR-3）。
   */
  const earlier = new SvelteMap<string, NarrowingEntry & { client: string }>();
  const SAVED_PHASES: ReadonlySet<NarrowingPhase> = RESUMABLE;
  // この読み手の知らない新しい版の写しがある（触らない）。
  let newer = $state(0);
  // 最後の一覧の取得に失敗した（表示している行は古いかもしれない）。
  let listFailed = $state(false);
  /**
   * 許可がまだ届いていないために一覧を読めない文（t549）。追加された端末では帯（`PermissionNotice`）が待っていると言うので
   * 出さず、届いたら自分で読み直す。
   */
  let keysMissing = $state("");
  // 一覧の更新を待つ間に、保存が応答しなくなった。
  let stalled = $state(false);

  // 版 2 の解除で選ぶテンプレート（一度ブロックしたアプリなので、はじめは最小）。
  let template = $state<PermissionTemplate>("minimal");
  let now = $state(0);
  const active = $derived(rows.filter((row) => !clientStatus(row, false).ended));
  const ended = $derived(rows.filter((row) => clientStatus(row, false).ended));

  function settings(): ClientSettings | undefined {
    const account = app.account;
    if (account === undefined) return undefined;
    const api = account.api.withRequestTimeout?.(10_000).interruptOnAbort?.() ?? account.api;
    const log =
      account.rt?.wasm === undefined
        ? account.log
        : namingNewerRules(
            openPermissionLog({
              wasm: account.rt.wasm,
              accountId: account.accountId,
              key: account.key,
              db: account.rt.db,
              anchor: account.identity.anchor,
              signerKey: account.identity.signer.groupKey,
              api,
              current: account.current,
            }),
            api,
          );
    return withClientResumes({
      api,
      log,
      accountId: account.accountId,
      signerKey: account.identity.signer.groupKey,
      active: () => app.account === account,
      onDisplacedLogout: (client) => {
        markNotes.set(client, { text: "前の切断は記録されていません。" });
      },
    });
  }

  async function readRows(current: ClientSettings): Promise<boolean> {
    const request = ++readSequence;
    const basis = await clientBasis(current.accountId).catch(() => null);
    try {
      if (current.active?.() === false) return false;
      const next = await clientEnv().listClients(current);
      if (disposed || request !== readSequence || current.active?.() === false) return false;
      // oxlint-disable-next-line oxc/no-map-spread -- Bind the basis to this displayed row even if a caller reuses a row object.
      rows = next.map((row) => {
        const listed = { ...row };
        if (basis !== null) rowBasis.set(listed, basis);
        return listed;
      });
      listFailed = false;
      keysMissing = "";
      now = current.api.now();
      for (const row of rows) {
        if (row.session?.state === "logged_out" || row.session?.state === "blocked")
          stopped.delete(row.client);
      }
      return true;
    } catch (cause) {
      if (request !== readSequence) return false;
      listFailed = true;
      const awaited = cause instanceof PermissionLogStopped && cause.reason === "no_epoch_keys";
      keysMissing = awaited ? describeError(cause) : "";
      if (!awaited) globalError(describeError(cause));
      return false;
    } finally {
      loaded = true;
    }
  }

  /** 全体の文（起点を持たない。いつも一覧の上）。今の `error ||=` と同じく、空のときだけ書く。 */
  function globalError(text: string): void {
    if (error !== "") return;
    error = text;
    errorFrom = undefined;
  }

  function globalNotice(text: string): void {
    if (notice !== "") return;
    notice = text;
    noticeFrom = undefined;
  }

  function clearTexts(): void {
    error = "";
    notice = "";
    errorFrom = undefined;
    noticeFrom = undefined;
  }

  /** 表示している一覧が、その対象の今の完了の数より前に始めた取得（2.3 の 1）。 */
  const outcomeKey = (client: string, narrowedAt: number) => `${client}:${narrowedAt}`;

  /**
   * 中断した承認を再開する（操作のあと・一覧の更新・同期・「承認し直しを続ける」のすべての入口）。
   * 保存した 2 段の縮小の承認し直しは、保存の client と narrowedAt から対象を復元し（M3）、再開の一件ごとの結果を
   * 同じ操作に結び付けて、縮小の様子に反映する。
   */
  // oxlint-disable-next-line eslint/max-lines-per-function -- The aggregation follows the existing per-copy notices.
  async function continueApprovals(current: ClientSettings): Promise<void> {
    // 保存を読めなくても、メモリの cancel の照合と取り消しへ進む（R5）。保存が分からないあいだ、http・confirm は
    // 進めない（承認の流れが storage_failed で止める）。
    if (!restoreSaved(current)) globalError(STORAGE_UNREADABLE);
    // 自分の承認し直しの、再開の一件ごとの結果（null は確定を確かめた）。ほかの承認は、従来どおり一つの通知にまとめる。
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- この呼び出しの中だけの集計で、描画に使わない
    const outcomes = new Map<string, { op: PendingApproval; failure: unknown }>();
    let others = 0;
    let otherFailure: unknown;
    try {
      await clientEnv().resumeApprovals(current, (op, failure) => {
        if (failure instanceof ClientDeferred || failure instanceof MarkUnwritable) {
          outcomes.set(op.operationId, { op, failure });
          outcomes.set(outcomeKey(op.client, op.shown?.narrowedAt ?? 0), { op, failure });
          markNotes.set(op.client, {
            text: failure instanceof ClientDeferred ? DEFERRED : MARK_LATER_UNSENT,
            check: true,
          });
          return;
        }
        const at = op.shown?.narrowedAt;
        if (
          (at !== undefined && narrowings.get(op.client)?.narrowedAt === at) ||
          earlier.has(op.operationId)
        ) {
          outcomes.set(outcomeKey(op.client, at ?? 0), { op, failure: failure ?? null });
          outcomes.set(op.operationId, { op, failure: failure ?? null });
        } else if (
          at === undefined &&
          (failure instanceof CancelPending || failure instanceof ProvisionalUnknown)
        ) {
          // 保存から再開した単段の操作が、まだ続けられる（取り消しの途中・未確定）: 操作ごとの通知で出し、このページの
          // メモリの写しで今続ける手段を残す（保存を読めない・書けないとき、全体の文だけにしない。PR-3）。
          earlier.set(op.operationId, { client: op.client, phase: "unconfirmed", op });
          outcomes.set(op.operationId, { op, failure });
        } else if (at === undefined && failure !== undefined && !settledFailure(failure)) {
          // 保存から再開した単段の操作の、結果の種類を決めない失敗（進める直前の保存の読み直しの失敗、通信のエラーなど）:
          // 初回の操作と同じく、手元の操作で結果を照合し、続けられる結果なら写しと保存の状況を操作ごとの通知に持つ
          // （差し戻し 1。保存を読めないあいだ、承認の流れは cancel 以外を進めない＝ R5 のまま）。
          earlier.set(op.operationId, { client: op.client, phase: "unconfirmed", op });
          outcomes.set(op.operationId, { op, failure });
        } else if (failure === undefined) others += 1;
        else otherFailure ??= failure;
      });
    } catch (cause) {
      if (![...outcomes.values()].some(({ failure }) => failure === cause)) otherFailure ??= cause;
    }
    if (others > 0) globalNotice("中断していた承認を完了しました。");
    if (otherFailure !== undefined)
      globalError(
        `中断していた承認を完了できませんでした。${approvalFailureText(otherFailure, !shared) ?? describeError(otherFailure)}`,
      );
    await settleNarrowings(current, outcomes);
    await settleEarlier(current, outcomes);
  }

  /** 保存した 2 段の縮小の承認し直しと、新しい版の写しの数を読む。保存を読めなければ false（何も変えない）。 */
  function restoreSaved(current: ClientSettings): boolean {
    let saved: PendingApproval[];
    try {
      saved = clientEnv().savedNarrowings(current);
      newer = clientEnv().newerOperations(current).length;
    } catch {
      return false;
    }
    for (const op of saved) {
      const narrowedAt = op.shown?.narrowedAt;
      if (narrowedAt === undefined) continue;
      if (earlier.has(op.operationId)) continue;
      const known = narrowings.get(op.client);
      if (known === undefined || known.narrowedAt !== narrowedAt)
        setNarrowing(op.client, {
          phase:
            op.stage === "cancel"
              ? op.cancelReason === "expired"
                ? "expired"
                : "cancelling"
              : "unconfirmed",
          narrowedAt,
          op,
          ...(op.cancelReason === undefined ? {} : { reason: op.cancelReason }),
        });
      else if (known.op === undefined) narrowings.set(op.client, { ...known, op });
    }
    return true;
  }

  /**
   * アプリの縮小の様子を差し替える。前の操作がまだ続けられる（メモリにしか写しが無いこともある）なら、差し替える前に
   * 操作ごとに退けて（`earlier`）、照合と取り消しを続ける。自分のタブで次の操作を始めるときも、別のタブの操作を保存から
   * 復元するときも、同じ処理を使う。
   */
  function setNarrowing(client: string, entry: NarrowingEntry): void {
    const previous = narrowings.get(client);
    if (
      previous?.op !== undefined &&
      SAVED_PHASES.has(previous.phase) &&
      previous.op.operationId !== entry.op?.operationId
    )
      earlier.set(previous.op.operationId, { ...previous, client });
    narrowings.set(client, entry);
  }

  /**
   * 再開の結果と、手元の操作の照合から、縮小のあとの様子を決め直す（M1a・M2a）。一覧と、ほかの操作の結果は見ない。
   * 再開の報告が無い続けられる操作（保存が別のタブで消えた、書けなかった）も、保存の有無ではなく手元の操作で照合する。
   */
  async function settleNarrowings(
    current: ClientSettings,
    outcomes: ReadonlyMap<string, { op: PendingApproval; failure: unknown }>,
  ): Promise<void> {
    /* oxlint-disable eslint/no-await-in-loop -- one saved approval at a time */
    for (const [client, entry] of narrowings) {
      const at = entry.narrowedAt;
      if (at === undefined || entry.phase === "narrowing") continue;
      const next = await settleEntry(current, entry, outcomes.get(outcomeKey(client, at)));
      // その間に別の操作を始めていたら、古い様子で上書きしない。
      if (next !== undefined && narrowings.get(client)?.narrowedAt === at)
        narrowings.set(client, next);
    }
    /* oxlint-enable eslint/no-await-in-loop */
  }

  /** 前の操作（同じアプリの次の縮小で退けたもの）を、操作ごとに続ける。言い切った結果は、次の操作まで出す。 */
  async function settleEarlier(
    current: ClientSettings,
    outcomes: ReadonlyMap<string, { op: PendingApproval; failure: unknown }>,
  ): Promise<void> {
    /* oxlint-disable eslint/no-await-in-loop -- one approval at a time */
    for (const [operationId, entry] of earlier) {
      // 今の縮小の様子が同じ操作を持つなら、そちらで続ける（同じ操作を二度出さない）。
      if ([...narrowings.values()].some(({ op }) => op?.operationId === operationId)) {
        earlier.delete(operationId);
        continue;
      }
      const next = await settleEntry(current, entry, outcomes.get(operationId));
      if (next !== undefined) earlier.set(operationId, { ...next, client: entry.client });
    }
    /* oxlint-enable eslint/no-await-in-loop */
  }

  /**
   * 再開の報告の無い、続けられる操作を、このページのメモリの写しで続けるか（`continueApproval`）。保存に写しが無い
   * （書けなかった）取り消しと、仮記録の結果の分からない操作は続ける（R5）。保存に写しが無い・分からないと伝えた操作
   * （`note`）と、保存の状況を読み直して保存にあると確かめられない単段の操作も、段階に依らず続ける（PR-3・差し戻し 1。
   * 「続ける」のボタンが、保存からの再開に任せて何もしない、とならないように）。保存を読めなければ、承認の流れが cancel
   * だけ進める。
   */
  function fromMemory(current: ClientSettings, entry: NarrowingEntry): boolean {
    const held = entry.op;
    if (held === undefined) return false;
    if (held.stage === "cancel" || held.stage === "provisional" || entry.note !== undefined)
      return true;
    return entry.narrowedAt === undefined && clientEnv().copySaved(current, held) !== true;
  }

  /** 一つの操作の様子を、再開の結果か手元の写しの照合から決め直す（決められなければ undefined）。 */
  async function settleEntry(
    current: ClientSettings,
    entry: NarrowingEntry,
    outcome: { op: PendingApproval; failure: unknown } | undefined,
  ): Promise<NarrowingEntry | undefined> {
    let phase: NarrowingPhase | undefined;
    let failure: unknown = outcome?.failure ?? null;
    // 単段の操作（narrowedAt を持たない）は、照合のあとに写しの保存の状況を読み直す（差し戻し 1）。
    const single = entry.narrowedAt === undefined;
    let op = outcome?.op ?? entry.op;
    if (outcome?.failure === null) phase = "reapproved";
    else if (outcome !== undefined)
      phase = await clientEnv().reapprovalOutcome(current, outcome.op, outcome.failure);
    else if (
      SAVED_PHASES.has(entry.phase) &&
      entry.op !== undefined &&
      fromMemory(current, entry)
    ) {
      const held = entry.op;
      failure = await clientEnv()
        .continueApproval(current, held)
        .then(
          () => null,
          (cause: unknown) => cause,
        );
      phase =
        failure === null
          ? "reapproved"
          : await clientEnv().reapprovalOutcome(current, held, failure);
    } else if (SAVED_PHASES.has(entry.phase) && entry.op !== undefined)
      phase = await clientEnv().reapprovalOutcome(current, entry.op);
    if (failure instanceof CancelPending || failure instanceof ProvisionalUnknown) op = failure.op;
    if (phase === undefined) return undefined;
    const { note: _note, saved: _saved, stuck: _stuck, ...rest } = entry;
    const detail = failureDetail(failure, entry.residue);
    return {
      ...rest,
      ...(op === undefined ? {} : { op }),
      ...detail,
      ...nextSaving(
        entry,
        phase,
        failure,
        detail.residue === true,
        op,
        single && op !== undefined ? () => clientEnv().copySaved(current, op) : undefined,
      ),
      phase,
    };
  }

  /**
   * 決め直した様子の、写しの保存の状況（`note`・`saved`）と片付けの印（`stuck`）。続けられる様子だけが持つ。
   * 保存の状況は、失敗が伝えたとき（cancel・provisional の写しの保存を読み直した）だけ決め直す。伝えなければ、写しが保存に
   * あると確かめるか、結果を言い切るまで残す（保存を読めないままの再試行＝ storage_failed などでは、まだ分からない）。
   * 取り消しが未確認の段階へ進んだのに伝えられなければ、写しの保存を確かめ直していないので、保存不明の文にする。
   * 古い写しが残り得る（residue）ときは、その文が言う。
   */
  function nextSaving(
    entry: NarrowingEntry,
    phase: NarrowingPhase,
    failure: unknown,
    residue: boolean,
    op: PendingApproval | undefined,
    reread?: () => boolean | undefined,
  ): { note?: string; saved?: true; stuck?: true } {
    if (!SAVED_PHASES.has(phase)) return {};
    const stuck =
      failure instanceof ProvisionalUnknown
        ? failure.stuck
        : entry.stuck === true && op?.stage === "provisional";
    const marked = stuck ? { stuck: true as const } : {};
    if (residue) return marked;
    const reported = savedReport(failure);
    if (reported !== undefined) return { ...saveState(reported.saved), ...marked };
    // 失敗が保存の状況を伝えない単段の操作（通常のエラー、保存のキューに載らなかった）は、照合のあとに読み直す。
    if (reread !== undefined) return { ...saveState(reread()), ...marked };
    const toCancel =
      (phase === "cancelling" || phase === "expired") &&
      entry.phase !== "cancelling" &&
      entry.phase !== "expired";
    if (toCancel && (entry.note !== undefined || entry.saved === true))
      return { note: SAVE_UNKNOWN, ...marked };
    return {
      ...(entry.note === undefined ? {} : { note: entry.note }),
      ...(entry.saved === true ? { saved: true as const } : {}),
      ...marked,
    };
  }

  /** 失敗が伝える、写しの保存の状況（PR-3）。伝えなければ undefined（前の様子を保つ）。 */
  function savedReport(failure: unknown): { saved: boolean | undefined } | undefined {
    if (
      failure instanceof CancelPending ||
      failure instanceof ProvisionalUnknown ||
      failure instanceof SingleUnsettled
    )
      return { saved: failure.saved };
    return undefined;
  }

  /** 保存に写しがあると確かめた印、または保存の状況の注意（保存の状況だけを言い、ボタンの名前は言わない）。 */
  function saveState(saved: boolean | undefined): { note?: string; saved?: true } {
    return saved === true ? { saved: true } : { note: savedNote(saved) };
  }

  /**
   * 単段の操作の、続けられる様子・言い切った結果を、操作に結び付けた通知（`earlier`）に持つ（PR-3）。全体の通知には
   * 重ねない（同じ操作を再開で確かめたら、その通知が更新される。L73）。古い写しが残り得る（residue）ときは、その文が言う。
   */
  function holdSingle(op: PendingApproval, phase: NarrowingPhase, failure: unknown): void {
    const detail = failureDetail(failure);
    const reported = savedReport(failure);
    const resumable = SAVED_PHASES.has(phase);
    earlier.set(op.operationId, {
      client: op.client,
      phase,
      ...(resumable ? { op } : {}),
      ...detail,
      ...(resumable && detail.residue !== true && reported !== undefined
        ? saveState(reported.saved)
        : {}),
      ...(resumable && failure instanceof ProvisionalUnknown && failure.stuck
        ? { stuck: true as const }
        : {}),
    });
  }

  /** 失敗から、cancel の段階の理由・古い写しの残り・未確定の理由（画面の文）を取り出す。 */
  function failureDetail(
    failure: unknown,
    residue = false,
  ): { reason?: CancelReason; residue?: boolean; detail?: string } {
    if (failure instanceof CancelPending)
      return { reason: failure.reason, residue: residue || failure.residue };
    if (failure === null || failure === undefined) return { residue };
    if (failure instanceof SingleUnsettled)
      return { residue, detail: describeError(failure.reason) };
    return { residue, detail: describeError(failure) };
  }

  /** `from`: 利用者の切断の操作（`run()`）の対象。再開（`reload()`）の失敗は全体の文。 */
  function showLogoutFailure(cause: unknown, from?: string): void {
    const message = `ログアウトを完了できませんでした。${describeError(cause)}`;
    if (cause instanceof LogoutStopped && cause.code !== "conflict") {
      stopped.set(
        cause.client,
        message +
          " 一覧から再試行できます。接続アプリ側に切断操作があれば、そちらからも切断できます。",
      );
    } else if (error === "") {
      error = message;
      errorFrom = from;
    }
  }

  async function reload(): Promise<void> {
    const current = settings();
    if (current === undefined || busy) return;
    busy = true;
    error = "";
    errorFrom = undefined;
    await tellStall(readAgain(current), (silent) => {
      stalled = silent;
    });
  }

  async function readAgain(current: ClientSettings): Promise<void> {
    try {
      if (!clientLocksAvailable(current)) {
        showLocksUnavailable();
        await readRows(current);
        return;
      }
      await continueApprovals(current);
      try {
        const results = await clientEnv().resumeLogouts(current);
        for (const result of results) {
          if (result.status === "failed") showLogoutFailure(result.cause);
        }
        if (results.some((result) => result.status === "completed")) {
          notice = "中断していたログアウトを完了しました。";
          noticeFrom = undefined;
        }
      } catch (cause) {
        showLogoutFailure(cause);
      }
      await readRows(current);
    } finally {
      busy = false;
    }
  }

  $effect(() => {
    if (app.phase !== "ready") return;
    void untrack(reload);
    // 結果不明の印（2.3 の 2）を、この文書で一度読んでおく（門は、押すたびにこの写しで照合する）。
    const account = untrack(() => app.account?.accountId);
    if (account !== undefined)
      void readMarks(account).catch(() => {
        markNotes.set(ALL_MARKS, { text: ONCE_TEXT.unreadable, check: true });
      });
    const wake = () => {
      if (document.visibilityState === "visible") void reload();
    };
    const stop = listenAccount(["sync"], wake);
    const timer = setInterval(() => {
      if (document.visibilityState === "visible" && boundClient !== undefined && !busy)
        void loadMarks(boundClient);
    }, 1_000);
    document.addEventListener("visibilitychange", wake);
    return () => {
      stop();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", wake);
    };
  });

  /** 許可が届いたと帯が確かめたら、開いたままの一覧を読み直す。一度の確かめにつき一回だけ。 */
  let reloadedFor: ReadonlySet<string> | undefined;
  $effect(() => {
    const members = app.publishedMembers;
    if (keysMissing === "" || busy || members === undefined || members === reloadedFor) return;
    if (app.permissionDiagnostic !== undefined) return;
    reloadedFor = members;
    loaded = false;
    void untrack(reload);
  });

  /**
   * 利用者の操作（新しい操作 (C)）を一回。`target` はその操作のアプリ（完全な鍵。文の起点と送信中の印）。
   * 2.3 の門（同じ文書の表・結果不明の印・一覧の新しさ）を通してから送る。切断は、保存した切断が無く新しい ID を作る
   * 分岐だけが門を通る（`logoutClient` の `fresh`。5.2.1 の 1）。門が送らなかったときは、一覧の取得も再開もしない。
   */
  // oxlint-disable-next-line eslint/max-lines-per-function -- 今の `run()` に、門と送信中の印と文の起点を足した一か所
  async function run(
    target: string,
    basis: ClientBasis | undefined,
    action: (
      current: ClientSettings,
      fresh: (retry?: PendingLogout) => Promise<void>,
    ) => Promise<void>,
    done: string,
    logout?: string,
    narrows?: string,
  ): Promise<void> {
    const plain = settings();
    if (plain === undefined || busy) return;
    busy = true;
    inFlight = { client: target, seq: ++sendSeq };
    for (const [client, entry] of markNotes)
      if (client === target && entry.check !== true) markNotes.delete(client);
    let refused = false;
    // 前の操作について言い切った様子は、新しい操作で消す。保存した承認し直し（続けられるもの）は残す（M3）。
    for (const [client, entry] of narrowings)
      if (!SAVED_PHASES.has(entry.phase)) narrowings.delete(client);
    for (const [operationId, entry] of earlier)
      if (!SAVED_PHASES.has(entry.phase)) earlier.delete(operationId);
    if (logout !== undefined) stopped.delete(logout);
    ending = logout;
    clearTexts();
    try {
      await withClientSection(plain, target, async (current, begin) => {
        const fresh = (retry?: PendingLogout) =>
          begin(
            basis,
            async () =>
              (await clientEnv().listClients(current)).find((row) => row.client === target),
            retry,
          );
        if (logout === undefined) await fresh();
        if (narrows !== undefined) setNarrowing(narrows, { phase: "narrowing" });
        await action(current, fresh);
      });
      notice = done;
      noticeFrom = target;
      editing = undefined;
      // 縮小の結果は action が決める（`narrowed`）。決めなかったら、縮小中の表示を消す。
      clearProgress(narrows);
    } catch (cause) {
      clearProgress(narrows);
      if (cause instanceof OnceRefused) {
        refused = true;
        refuse(cause, target);
      } else if (cause instanceof ClientDeferred) {
        refused = true;
        if (cause.reason === "local") markNotes.delete(target);
        error = cause.reason === undefined ? DEFERRED : deferredText[cause.reason];
        errorFrom = target;
      } else showFailure(cause, target, logout);
    } finally {
      inFlight = undefined;
      // 操作のあとの再開や読み直しが失敗しても、画面の busy は必ず解く（取り消しを続ける・一覧の更新を残す）。
      // 門が送らなかったとき（切断の新しい ID の分岐）は、何も読まない（2.3 の門は一覧を取得しない）。
      try {
        if (!refused && plain.active?.() !== false) {
          if (logout === undefined) await continueApprovals(plain);
          await readRows(plain);
        }
      } catch (cause) {
        globalError(describeError(cause));
      } finally {
        ending = undefined;
        busy = false;
        inFlight = undefined;
      }
      showMirrored(target);
    }
  }

  /** 門が送らなかった（2.3 の 1・2）。何も送っていない。 */
  function refuse(cause: unknown, target: string): void {
    if (!(cause instanceof OnceRefused)) {
      error = describeError(cause);
      errorFrom = target;
      notice = "";
      return;
    }
    if (cause.reason === "locks-unavailable") {
      showLocksUnavailable();
      return;
    }
    if (cause.reason === "pending" || cause.reason === "unreadable") {
      markNotes.set(cause.reason === "unreadable" ? ALL_MARKS : target, {
        text: ONCE_TEXT[cause.reason],
        check: true,
      });
      return;
    }
    error = cause.reason === "stale" ? BASIS_STALE : ONCE_TEXT.running;
    if (cause.reason === "stale") editing = undefined;
    errorFrom = target;
    notice = "";
  }

  function showLocksUnavailable(): void {
    markNotes.set(ALL_MARKS, { text: ONCE_TEXT["locks-unavailable"], warning: true });
  }

  /**
   * そのアプリの結果不明の印を読み直し（シートを開いたとき）、シートに「前の操作の結果をまだ確かめられていません。」と
   * 「確かめる」を出す。読んだ写しは、門が押すたびに使う（2.3 の 2）。
   */
  async function loadMarks(client: string): Promise<void> {
    const current = settings();
    if (current === undefined) return;
    const status = await clientGateStatus(current, client);
    if (app.account?.accountId !== current.accountId || boundClient !== client) return;
    const shown = markNotes.get(client);
    if (status === "elsewhere") markNotes.set(client, { text: BUSY_TARGET, check: true });
    else if (status === "sending" && !(errorFrom === client && error === ONCE_TEXT.running))
      markNotes.set(client, { text: "この画面で前の操作を処理しています。" });
    else if (status === "locks-unavailable") showLocksUnavailable();
    else if (status === "unreadable")
      markNotes.set(ALL_MARKS, { text: ONCE_TEXT.unreadable, check: true });
    else if (status === "pending" && (shown === undefined || shown.text === BUSY_TARGET))
      markNotes.set(client, { text: ONCE_TEXT.pending, check: true });
    else if (
      status === "ready" &&
      (shown?.text === BUSY_TARGET || shown?.text === ONCE_TEXT.pending)
    )
      markNotes.delete(client);
  }

  /** この文書が読んだ印の写しから、そのアプリの門の文を出し直す（IndexedDB は待たない）。 */
  function showMirrored(client: string): void {
    const current = settings();
    if (current === undefined) return;
    if (clientSectionIsLocal(current.accountId, client)) return;
    const marked = markedInMirror(current.accountId, client);
    if (marked === undefined) return;
    if (marked === "unreadable") {
      markNotes.set(ALL_MARKS, { text: ONCE_TEXT.unreadable, check: true });
      return;
    }
    // この文書で走っている (C) の印は、その操作の終わりに片付く（門の文は「まだ送っています」）。
    const held = marked;
    const shown = markNotes.get(client);
    if (held) {
      if (shown?.check !== true) markNotes.set(client, { text: ONCE_TEXT.pending, check: true });
    } else if (shown?.check === true && shown.text === ONCE_TEXT.pending) markNotes.delete(client);
  }

  /**
   * 「確かめる」: 検証済みのログを読み直し、そのアプリの印の試みの状態を決め直す。着き得る試みが無くなった印を外し、
   * 操作の状態の文（L73）を一回出す。外したら完了の数を進める（一覧を読み直してから送る。2.3 の 2）。
   */
  async function recheck(client: string): Promise<void> {
    const current = settings();
    if (current === undefined || busy) return;
    busy = true;
    try {
      const read: { row?: ClientRow | undefined } = {};
      const result = await recheckClient(current, client, async () => {
        if (!(await readRows(current))) return;
        read.row = rows.find((row) => row.client === client);
        return read.row ?? null;
      });
      if (result.publicationFailed === true) {
        markNotes.set(client, { text: MARK_CHECK_UNSAVED, check: true, warning: true });
        return;
      }
      // この照合の中で読んだ行だけを、二つ目の鍵で発行・確認した世代に結び付ける（docs/send-once.md §1.2 の 3、
      // §3「新しく表示した一覧で利用者が操作を選び直せる」。L131 F6）。後から読み直した行は、その取得の根拠のまま。
      if (read.row !== undefined && result.basis !== undefined)
        rowBasis.set(read.row, result.basis);
      markNotes.delete(ALL_MARKS);
      showMarks(client, result.settled, result.pending, result.competition !== undefined);
      if (result.chooseBlockAgain === true && result.pending.length === 0)
        markNotes.set(client, {
          text: "権限の記録は確認できました。接続の状態を一覧で確かめて、必要な操作をもう一度選んでください。",
        });
    } catch (cause) {
      if (cause instanceof OnceRefused && cause.reason === "locks-unavailable")
        showLocksUnavailable();
      else if (cause instanceof MarksUnreadable)
        markNotes.set(ALL_MARKS, { text: ONCE_TEXT.unreadable, check: true });
      else
        markNotes.set(client, {
          text: cause instanceof ClientDeferred ? DEFERRED : describeError(cause),
          check: true,
          warning: true,
        });
    } finally {
      busy = false;
    }
  }

  /** 「前の操作を続ける」: 検証済みの head が H のときだけ、同じ記録を H に条件つきで送る（2.3 の 2）。 */
  async function resendPrevious(client: string, view: MarkView): Promise<void> {
    const current = settings();
    if (current === undefined || busy) return;
    busy = true;
    inFlight = { client, seq: (sendSeq += 1) };
    try {
      const after = await resumeClientMark(current, view);
      if (after === null) {
        busy = false;
        await recheck(client);
      } else {
        markNotes.set(client, {
          text: MARK_OUTCOME_TEXT[after.outcome],
          ...(after.kept ? { check: true as const } : {}),
        });
      }
    } catch (cause) {
      if (cause instanceof OnceRefused && cause.reason === "locks-unavailable")
        showLocksUnavailable();
      else if (cause instanceof MarkUnwritable)
        markNotes.set(client, { text: MARK_LATER_UNSENT, check: true, warning: true });
      else if (cause instanceof MarksUnreadable)
        markNotes.set(ALL_MARKS, { text: ONCE_TEXT.unreadable, check: true });
      else markNotes.set(client, { text: describeError(cause), check: true, warning: true });
    } finally {
      busy = false;
      inFlight = undefined;
    }
  }

  function showMarks(
    client: string,
    settled: readonly MarkOutcome[],
    pending: readonly MarkView[],
    competing = false,
  ): void {
    if (pending.length > 0) {
      const resend = pending.find((view) => view.resend !== undefined);
      markNotes.set(client, {
        text: competing
          ? "前の切断の結果はまだ確かめられていません。更新した一覧から操作を選び直せます。"
          : ONCE_TEXT.pending,
        check: true,
        ...(resend === undefined || competing ? {} : { resend }),
      });
      return;
    }
    if (settled.length === 0) {
      markNotes.delete(client);
      return;
    }
    markNotes.set(client, {
      text: [...new Set(settled.map((outcome) => MARK_OUTCOME_TEXT[outcome]))].join(""),
    });
  }

  /** 操作の失敗を出す。承認の結果の文（5.1.1 の表）は、この操作について確かめたことだけを言う。 */
  // oxlint-disable-next-line eslint/max-lines-per-function -- 今の分け方に、印の保存の失敗（2.3 の 2）を足した一か所
  function showFailure(cause: unknown, target: string, logout: string | undefined): void {
    errorFrom = target;
    if (cause instanceof MarkUnwritable) {
      // 試みの H を書けなかったので、その試みは送らなかった（2.3 の 2 の保存の失敗、5.2.1 の 3）。
      editing = undefined;
      markNotes.set(target, {
        text: cause.first
          ? logout === undefined
            ? MARK_NOT_STARTED
            : MARK_LOGOUT_UNSENT
          : MARK_LATER_UNSENT,
        check: true,
        warning: true,
      });
      return;
    }
    const approval = approvalFailureText(cause, !shared);
    // 世代の不一致は、別の端末が先に変えた。フォームを閉じ、取り直した最新の状態から再判断してもらう。
    if (cause instanceof NarrowedOnly) {
      // 取り消しは確定した。承認し直しが保留か、止まったかは、自分の操作の結果から決める（一覧は見ない）。
      editing = undefined;
      if (cause.op !== undefined) earlier.delete(cause.op.operationId);
      const detail = failureDetail(cause.reason);
      const reported = savedReport(cause.reason);
      narrowings.set(cause.client, {
        phase: cause.state,
        narrowedAt: cause.narrowedAt,
        ...(cause.op === undefined ? {} : { op: cause.op }),
        ...detail,
        ...(cause.pending && detail.residue !== true && reported !== undefined
          ? saveState(reported.saved)
          : {}),
        ...(cause.pending && cause.reason instanceof ProvisionalUnknown && cause.reason.stuck
          ? { stuck: true as const }
          : {}),
      });
    } else if (cause instanceof SingleUnsettled) {
      // 単段の操作で、仮記録を書いたあと結果を決められなかった: 手元の写しを操作ごとに持ち、今続けられるようにする（PR-3）。
      editing = undefined;
      holdSingle(cause.op, cause.state, cause);
    } else if (cause instanceof CancelPending || cause instanceof ProvisionalUnknown) {
      // 単段の操作の、取り消しの途中・仮記録の結果の分からない操作: このページのメモリの写しを操作ごとに持つ。一覧の更新で
      // 続くと言うのは、保存に写しがあると確かめたときだけ（L73。再開は保存しか読まない）。
      editing = undefined;
      holdSingle(
        cause.op,
        cause instanceof CancelPending
          ? cause.reason === "expired"
            ? "expired"
            : "cancelling"
          : "unconfirmed",
        cause,
      );
    } else if (approval !== undefined) {
      editing = undefined;
      error = approval;
    } else if (failureCode(cause) === "conflict") {
      editing = undefined;
      error = "別の操作と重なりました。最新の一覧を確かめてから、もう一度操作してください。";
    } else if (logout === undefined) {
      error = describeError(cause);
    } else showLogoutFailure(cause, target);
  }

  // 版 1 では、block・取り消しの確定に、確定の前に許可した処理が終わりうることを添える（5.1.1 の既知の制限）。
  const restrict = (row: ClientRow, effect: "block" | "revoke", done: string) =>
    run(
      row.client,
      rowBasis.get(row),
      (current) =>
        clientEnv().restrictClient(current, row.client, effect, row.session?.generation ?? 0),
      shared ? done : `${done}${LEGACY_IN_FLIGHT}`,
    );

  // 保存した切断があれば同じ ID で続け（(A)）、無ければ新しい ID を作る分岐だけが門を通る（5.2.1 の 1・4）。
  const logout = (row: ClientRow) =>
    run(
      row.client,
      rowBasis.get(row),
      (current, fresh) => clientEnv().logoutClient(current, row, fresh),
      "ログアウトしました。",
      row.client,
    );

  /** 2 段の縮小の結果（自分の記録）を、縮小の様子にする。 */
  function narrowed(client: string, result: NarrowResult | "widened"): void {
    if (result !== "widened") narrowings.set(client, { phase: result });
  }

  function clearProgress(client: string | undefined): void {
    if (client !== undefined && narrowings.get(client)?.phase === "narrowing")
      narrowings.delete(client);
  }

  function approve(permissions: Permissions): void {
    const target = editing;
    if (target === undefined) return;
    // 承認し直しは、フォームを開いたときの行に束縛する（合計が減るなら狭める記録を先に書く、I3b-2t）。
    const shown = target.row;
    const narrows =
      target.kind === "reauthorize" &&
      shown !== undefined &&
      reduces(shown.permissionsV2 ?? shown.permissions ?? { methods: [], kinds: [] }, permissions);
    void run(
      target.client,
      target.listed,
      async (current) => {
        if (target.kind === "reauthorize" && shown !== undefined)
          narrowed(target.client, await clientEnv().saveGrant(current, shown, permissions));
        else if (target.kind === "unblock")
          // 単段の操作（PR-3）: 仮記録を書いた手元の操作を受け取り、保存を書けなくても、このページで続けられる。
          await clientEnv().unblockClient(current, target.client, permissions, {
            generation: target.generation,
            basis: target.basis,
          });
        else
          await clientEnv().approveClient(current, target.client, target.kind, permissions, {
            generation: target.generation,
            basis: target.basis,
          });
      },
      target.kind === "unblock" ? "ブロックを解除しました。" : "権限を設定し直しました。",
      undefined,
      narrows ? target.client : undefined,
    );
  }

  /** 版 2: 旧版の大きな範囲をまとめて取り消す（2 段の縮小）。 */
  function revokeWholeRange(row: ClientRow, range: RangeSummary): void {
    void run(
      row.client,
      rowBasis.get(row),
      async (current) => narrowed(row.client, await clientEnv().revokeRange(current, row, range)),
      `旧版の範囲 kind ${range.from}-${range.to} を取り消しました。`,
      undefined,
      row.client,
    );
  }

  /**
   * 保留中の承認し直しを、その場で続ける（N2）。結果は再開が書いた記録から決める。`client` は押した通知のアプリ
   * （送信中の印。再開はすべての操作を続け、結果はそれぞれの操作の通知に出る。1.4）。
   */
  async function resumeReapproval(client: string): Promise<void> {
    const current = settings();
    if (current === undefined) return;
    if (busy) {
      queuedResume = client;
      return;
    }
    busy = true;
    inFlight = { client, seq: (sendSeq += 1) };
    clearTexts();
    try {
      await continueApprovals(current);
      await readRows(current);
    } catch (cause) {
      if (!(cause instanceof ClientDeferred)) throw cause;
      markNotes.set(client, { text: DEFERRED, check: true });
    } finally {
      busy = false;
      inFlight = undefined;
    }
  }

  $effect(() => {
    if (busy || queuedResume === undefined) return;
    const client = queuedResume;
    queuedResume = undefined;
    void untrack(() => resumeReapproval(client));
  });

  /**
   * 後続を、この端末のログで確かめられないまま残った provisional の写しを、利用者の明示の操作で片付ける（PR-3）。
   * 権限ログには書かず、許可は変えない。承認の流れが Web Lock の下で読み直し、片付けてよいと確かめたときだけ写しを消す。
   * 消したら、この操作の結果は「確かめられない」とだけ言う。消さなかったら、写しを保ち、片付けなかったことだけを言う（承認・取り消しは進めない）。
   */
  async function discardCopy(client: string, op: PendingApproval | undefined): Promise<void> {
    const current = settings();
    if (current === undefined || op === undefined || busy) return;
    busy = true;
    inFlight = { client, seq: (sendSeq += 1) };
    clearTexts();
    try {
      if (await clientEnv().discardUnverifiable(current, op)) {
        const unknown = { phase: "unknown" as const };
        if (earlier.has(op.operationId)) earlier.set(op.operationId, { ...unknown, client });
        const shown = narrowings.get(client);
        if (shown?.op?.operationId === op.operationId) {
          const { op: _held, note: _note, saved: _saved, stuck: _stuck, ...rest } = shown;
          narrowings.set(client, { ...rest, ...unknown });
        }
      } else {
        // 片付けを見送った: 写しはそのまま。承認・取り消しの再開はしない（その通知の続ける操作に任せる。差し戻し 1）。
        notice = DISCARD_KEPT;
        noticeFrom = undefined;
      }
      await readRows(current);
    } finally {
      busy = false;
      inFlight = undefined;
    }
  }

  /** 版 2 の解除: 選んだテンプレートを、接続と同じ `expandTemplate` で展開して承認し直す。 */
  function unblockShared(): void {
    const target = editing;
    if (target === undefined) return;
    const chosen = template;
    void run(
      target.client,
      target.listed,
      async (current) => {
        await clientEnv().unblockClient(current, target.client, expandTemplate(chosen, null), {
          generation: target.generation,
          basis: target.basis,
        });
      },
      "ブロックを解除しました。",
    );
  }

  function setKind(row: ClientRow, kind: number, on: boolean): void {
    void run(
      row.client,
      rowBasis.get(row),
      (current) => clientEnv().setSignKind(current, row, kind, on),
      on
        ? `「${kindName(kind)}」を確認なしで署名するようにしました。`
        : `「${kindName(kind)}」を、署名のたびに確認するようにしました。`,
    );
  }

  function setDecryptAll(row: ClientRow, on: boolean): void {
    const kept = keepsPeerDecryption(row) ? "（相手を決めて許可した復号は残っています）" : "";
    void run(
      row.client,
      rowBasis.get(row),
      (current) => clientEnv().setDecryptAll(current, row, on),
      on
        ? "DM の読み取りを許可しました。このアプリは、あなたの DM をすべて読めます。"
        : `DM の読み取りを取り消しました。次に頼まれたときから、また確認します${kept}。`,
    );
  }

  function revokeGrant(row: ClientRow, grant: CryptoGrant): void {
    const covered = row.permissionsV2?.decryptAll === true && isDecryption(grant.method);
    void run(
      row.client,
      rowBasis.get(row),
      (current) =>
        clientEnv().revokeScope(current, row.client, { method: grant.method, peer: grant.peer }),
      `「${grant.title}」の許可を取り消しました。${
        covered
          ? "ただし、「DM をすべて読む」を許可しているので、この相手の分も、まだ確認なしで読めます。確認に戻すには、「DM をすべて読む」を切ってください。"
          : "次に頼まれたときに、また確認します。"
      }`,
    );
  }

  // 共有（API 版 2）か、従来（版 1。既定）か。判断の仕組みが違うので、説明も分ける。
  const shared = $derived(app.account?.api.protocol === 2);
  const userKey = $derived(app.account?.identity.user.groupKey ?? "");

  // ───── 接続アプリの詳細のシート（UI-S6b） ─────

  /**
   * URL から開けるか（1.5・docs/ui-sheets.md 3.3）。起動が済み、一覧を読み終えてから、先頭 16 桁がちょうど一件に合う
   * ときだけ。開いた後は、束ねた完全な鍵の行があるか（同じ先頭の別の行が現れても、対象は変わらない）。
   */
  function availability(target: SheetTarget): Availability {
    const started = afterStartup(app.phase);
    if (started !== "ok" || target.kind !== "client") return started;
    if (!loaded) return "pending";
    const prefix = target.params["c"] ?? "";
    const bound = boundClient;
    if (bound?.startsWith(prefix) === true)
      return rows.some((row) => row.client === bound) ? "ok" : "missing";
    return rows.filter((row) => row.client.startsWith(prefix)).length === 1 ? "ok" : "missing";
  }

  // 開いたシートを完全な鍵で束ね、閉じたらシートの中だけの状態（送っていない入力）を捨てる（1.3・1.5）。
  $effect(() => {
    const open = sheets.sheet;
    const prefix = open?.kind === "client" ? open.params["c"] : undefined;
    untrack(() => {
      if (prefix === undefined) {
        if (boundClient !== undefined) sheetClosed();
        return;
      }
      if (boundClient?.startsWith(prefix) !== true) {
        const matches = rows.filter((row) => row.client.startsWith(prefix));
        boundClient = matches.length === 1 ? matches[0]?.client : undefined;
      }
      if (boundClient !== undefined) void loadMarks(boundClient);
    });
  });

  function sheetClosed(): void {
    boundClient = undefined;
    lastShown = undefined;
    editing = undefined;
    template = "minimal";
  }

  const sheetRow = $derived.by(() => {
    const bound = boundClient;
    if (sheets.sheet?.kind !== "client" || bound === undefined) return;
    return (
      rows.find((row) => row.client === bound) ??
      (lastShown?.client === bound ? lastShown : undefined)
    );
  });
  $effect(() => {
    const bound = boundClient;
    const found = rows.find((row) => row.client === bound);
    untrack(() => {
      if (found !== undefined) lastShown = found;
    });
  });

  /** そのアプリの、続けるボタンを持つ通知（G-pending。2.1）。 */
  function resumableNotices(client: string): ResumableNotice[] {
    const list: ResumableNotice[] = [];
    const own = narrowings.get(client);
    if (own !== undefined && resumableNotice(own))
      list.push({
        id: own.op?.operationId ?? String(own.narrowedAt ?? ""),
        phase: own.phase,
        saving: savingText(own, false),
      });
    for (const [operationId, entry] of earlier)
      if (entry.client === client && resumableNotice(entry))
        list.push({
          id: operationId,
          phase: entry.phase,
          saving: savingText(entry, entry.narrowedAt === undefined),
        });
    return list;
  }

  /** 開いているシートのガード: 送信中（G-send）＞ 未確定（G-pending）＞ なし（2.1）。 */
  const clientGuard = $derived.by<SheetGuard | null>(() => {
    const bound = boundClient;
    if (bound === undefined) return null;
    if (inFlight?.client === bound) return sendGuard(inFlight.seq);
    return pendingGuard(resumableNotices(bound));
  });

  /** カードの開くボタン（1.2）。ブロック中の行は、解除の欄を開いた状態で出す（押した時点の行の世代と基準 B）。 */
  function openClient(row: ClientRow, unblock = false): void {
    if (sheets.sheet !== null) return;
    boundClient = row.client;
    void sheets.open("client", { c: clientPrefix(row.client) });
    // `open` は、開くと決めたら同期の間に `sheet` を置く（開かなかったら束ねを外す）。
    if (openKind() !== "client") {
      boundClient = undefined;
      return;
    }
    if (unblock) startUnblock(row);
  }

  /** 接続のシートで今つながったアプリの詳細へ替える（一覧に載せてから）。 */
  async function showPaired(client: string): Promise<void> {
    await reload();
    await sheets.switchTo("client", { c: clientPrefix(client) });
  }

  function openKind(): string | undefined {
    return sheets.sheet?.kind;
  }

  function startUnblock(row: ClientRow): void {
    template = "minimal";
    editing = {
      client: row.client,
      kind: "unblock",
      generation: row.session?.generation ?? 0,
      basis: row.startBasis,
      listed: rowBasis.get(row),
    };
  }

  function startReauthorize(row: ClientRow): void {
    editing = {
      client: row.client,
      kind: "reauthorize",
      generation: row.session?.generation ?? 0,
      basis: row.startBasis,
      listed: rowBasis.get(row),
      row: $state.snapshot(row),
    };
  }

  /** 今の一覧の、その行の確かめの段階（行が無ければ null）。 */
  function currentStage(client: string): string | null {
    const latest = rows.find((row) => row.client === client);
    return latest === undefined ? null : questionStage(latest);
  }

  /** 切断の確かめ（2.7）。窓を開いた時点の行の写しを渡す（更新で新しい接続に変わっていても、その接続は切らない）。 */
  function askLogout(row: ClientRow): void {
    const shown = $state.snapshot(row);
    const basis = rowBasis.get(row);
    if (basis !== undefined) rowBasis.set(shown, basis);
    sheets.ask(
      clientQuestions.logout(shown),
      () => currentStage(shown.client),
      () => void logout(shown),
    );
  }

  /** ブロックの確かめ（2.7・8 章の 2）。 */
  function askBlock(row: ClientRow): void {
    const shown = $state.snapshot(row);
    const basis = rowBasis.get(row);
    if (basis !== undefined) rowBasis.set(shown, basis);
    sheets.ask(
      clientQuestions.block(shown, shared),
      () => currentStage(shown.client),
      () => void restrict(shown, "block", "ブロックしました。"),
    );
  }

  /** DM の読み取りを付ける前の警告（許可は、窓で選んだときだけ。取り消しは確かめずに送る）。 */
  function askDecryptAll(row: ClientRow): void {
    const shown = $state.snapshot(row);
    const basis = rowBasis.get(row);
    if (basis !== undefined) rowBasis.set(shown, basis);
    sheets.ask(
      clientQuestions.decryptAll(shown),
      () => currentStage(shown.client),
      () => {
        setDecryptAll(shown, true);
      },
    );
  }

  /** 一覧の上の文の前置き（起点のアプリの短い鍵。全体の文には付けない）。 */
  const prefixed = (from: string | undefined, text: string): string =>
    from === undefined ? text : `${noticeKey(from)} ${text}`;
</script>

<svelte:head>
  <title>アプリ | Rime</title>
</svelte:head>

<main>
  <h1>接続アプリ</h1>
  {#if sheets.pageNotice !== null}
    <p class="notice" role="status">{sheets.pageNotice}</p>
  {/if}

  {#if app.phase === "loading"}
    <Starting />
  {:else if app.phase !== "ready"}
    <NotReady />
  {:else}
    <p class="lead">
      あなたの署名を使えるアプリ（Nostr
      クライアント）です。名前やサイトはアプリの申告で、確かめられていません。
    </p>
    <p class="lead">{MIXED_VERSION}</p>
    <!-- 一覧の上（docs/ui-s6-plan.md 1.4）: 全体の文と、シートを開いていないアプリの操作の通知（短い鍵つき）。 -->
    {#if error && placeOf(errorFrom, boundClient) === "list"}
      <p class="error" role="alert">{prefixed(errorFrom, error)}</p>
    {/if}
    {#if keysMissing && app.addedHere === false}
      <p class="error" role="alert">{keysMissing}</p>
    {/if}
    {#each narrowings as [client, entry] (client)}
      {#if placeOf(client, boundClient) === "list"}
        <ClientNotices
          place="list"
          {client}
          {entry}
          busy={busy && inFlight !== undefined}
          {shared}
          {listFailed}
          onresume={resumeReapproval}
          ondiscard={discardCopy}
        />
      {/if}
    {/each}
    {#each earlier as [operationId, entry] (operationId)}
      <!-- 同じアプリの次の操作で退けた、前の操作（操作ごと。まだ続けられる）。単段の操作のメモリの写しも、ここに出す。 -->
      {#if placeOf(entry.client, boundClient) === "list"}
        <ClientNotices
          place="list"
          client={entry.client}
          {entry}
          single={entry.narrowedAt === undefined}
          testid="earlier-narrowing"
          busy={busy && inFlight !== undefined}
          {shared}
          {listFailed}
          onresume={resumeReapproval}
          ondiscard={discardCopy}
        />
      {/if}
    {/each}
    {#each stopped as [client, message] (client)}
      {#if placeOf(client, boundClient) === "list"}
        <p class="error" role="alert">{noticeKey(client)} {message}</p>
      {/if}
    {/each}
    {#each markNotes as [client, note] (client)}
      {#if client === ALL_MARKS && boundClient === undefined && note.text === ONCE_TEXT["locks-unavailable"]}
        {@render markNote(client, note, false)}
      {:else if client !== ALL_MARKS && placeOf(client, boundClient) === "list"}
        {@render markNote(client, note, true)}
      {/if}
    {/each}
    {#if newer > 0}<p class="warning" role="status" data-testid="newer-copies">{NEWER_COPY}</p>{/if}
    {#if notice && placeOf(noticeFrom, boundClient) === "list"}
      <p class="success" role="status">{prefixed(noticeFrom, notice)}</p>
    {/if}
    {#if sheets.sheet?.kind !== "connect"}
      <ConnectResults flow={connectFlow} onOpen={() => void sheets.open("connect")} />
    {/if}
    <div class="actions">
      <button type="button" onclick={() => void sheets.open("connect")}>アプリをつなぐ</button>
      <button type="button" class="secondary" onclick={reload} disabled={busy}>
        一覧を更新する
      </button>
    </div>

    {#if stalled}
      <p class="error" role="alert">{READ_STALLED_NOTICE}{rows.length > 0 ? OLD_BELOW : ""}</p>
    {:else if !loaded}
      <p role="status">読み込んでいます…</p>
    {:else if rows.length === 0 && listFailed}
      <!-- 理由は上の文（許可を待っている間は、帯だけ）。読めていないので、アプリが無いとは言わない（t568）。 -->
      {#if !(keysMissing && app.awaitingPermissions)}
        <p class="notice" role="status">アプリの一覧を読めませんでした。</p>
      {/if}
    {:else if rows.length === 0}
      <p class="notice">
        まだアプリはありません。ホームの「アプリをつなぐ」から、bunker URI
        を作ってつないでください。
      </p>
    {/if}

    {#snippet appCard(row: ClientRow)}
      {@const status = clientStatus(row, ending === row.client)}
      {@const switches = kindSwitches(row)}
      <li class="card app-card" data-status={status.id}>
        <UnverifiedClient meta={NO_META} client={row.client} />
        <div class="legend app-states">
          <span class={`badge ${status.tone}`} data-testid="status">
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
        {#if status.id === "connected"}
          {#if shared}
            <p class="kv">
              <span class="kv-key">この端末で確認できた最後の利用</span>
              <span class="kv-val" data-testid="last-used">{lastUsedText(row, now)}</span>
            </p>
            <p class="kv">
              <span class="kv-key">確認なしで署名</span>
              <span class="kv-val">
                {[
                  ...switches.filter((item) => item.on).map((item) => kindShortName(item.kind)),
                  ...largeRanges(row).map(({ from, to }) => `旧版の範囲 kind ${from}-${to}`),
                ].join("、") || "なし（署名のたびに確認）"}
              </span>
            </p>
            {#if row.permissionsV2?.decryptAll === true}
              <p class="kv">
                <span class="kv-key">DM の読み取り</span>
                <span class="kv-val">許可（すべての相手）</span>
              </p>
            {/if}
          {:else if row.permissions !== undefined}
            <p class="kv">
              <span class="kv-key">確認なしで許すこと</span>
              <span class="kv-val">{describePermissions(row.permissions)}</span>
            </p>
          {/if}
        {/if}
        <!-- 操作と通知はシートへ移した（1.1・1.4）。カードには開くボタンを一つだけ置く（1.2）。 -->
        <div class="actions">
          {#if row.blocked}
            <button type="button" disabled={busy} onclick={() => openClient(row, true)}>
              ブロックを解除する
            </button>
          {:else if status.id === "connected"}
            <button
              type="button"
              class="secondary"
              aria-haspopup="dialog"
              disabled={busy}
              onclick={() => openClient(row)}
            >
              権限
            </button>
          {:else}
            <button
              type="button"
              class="secondary"
              aria-haspopup="dialog"
              onclick={() => openClient(row)}
            >
              詳細
            </button>
          {/if}
        </div>
      </li>
    {/snippet}

    <ul class="plain app-list" aria-label="接続アプリの一覧">
      {#each active as row (row.client)}
        {@render appCard(row)}
      {/each}
    </ul>
    {#if ended.length > 0}
      <details class="ended-apps">
        <summary>終了した接続（{ended.length}）</summary>
        <p class="muted small">
          ログアウト済みなど、いまは署名を頼めない接続です。ログアウト済みの記録は、30
          日を過ぎるとサーバが自動で整理します。
        </p>
        <ul class="plain app-list" aria-label="終了した接続の一覧">
          {#each ended as row (row.client)}
            {@render appCard(row)}
          {/each}
        </ul>
      </details>
    {/if}
    {#if shared}
      <h2 class="section">どのアプリでも、いつも毎回確認する種類</h2>
      <p class="muted small">
        次の種類は、権限を変えても「今後自動」にはできません。署名のたびに確認します。
      </p>
      <ul class="list" aria-label="いつも毎回確認する種類の一覧">
        {#each alwaysConfirmKinds() as kind (kind)}
          <li class="locked">
            <span class="tx"><b>{kindLabel(kind)}</b></span>
            <span class="chip warn">毎回確認</span>
          </li>
        {/each}
      </ul>
    {:else}
      <p class="notice" data-testid="legacy-note">
        この署名器は従来の方式（版 1）です。ここで選んだメソッドと kind
        の範囲は、そのまま確認なしで許可されます（プロフィール・フォローなどの kind
        も、範囲に入れれば確認なしで署名します）。
      </p>
    {/if}
    <h2 class="section">常に拒否</h2>
    <ul class="list" aria-label="常に拒否する種類の一覧">
      <li>
        <span class="tx">
          <b>{kindLabel(24133)}・未対応のメソッド</b>
          <span>アプリの許可や確認でも通しません。</span>
        </span>
        <span class="chip bad">拒否</span>
      </li>
    </ul>
  {/if}
</main>

{#snippet markNote(
  client: string,
  note: { text: string; check?: true; resend?: MarkView; warning?: true },
  listed: boolean,
)}
  <div data-testid="once-mark" data-client={client}>
    <p class={note.warning === true || note.check === true ? "warning" : "notice"} role="status">
      {listed && client !== ALL_MARKS ? `${noticeKey(client)} ${note.text}` : note.text}
    </p>
    {#if note.check === true && markNotes.get(ALL_MARKS)?.text !== ONCE_TEXT["locks-unavailable"]}
      {@const view = note.resend}
      <div class="actions">
        {#if view !== undefined}
          <button type="button" disabled={busy} onclick={() => void resendPrevious(client, view)}>
            {view.cancelOnly === true ? "取り消しを続ける" : "前の操作を続ける"}
          </button>
        {/if}
        <button
          type="button"
          class="secondary"
          disabled={busy}
          onclick={() => void recheck(client === ALL_MARKS ? (boundClient ?? client) : client)}
        >
          確かめる
        </button>
      </div>
    {/if}
  </div>
{/snippet}

{#if sheets.sheet?.kind === "connect"}
  <ConnectPanel
    controller={sheets}
    flow={connectFlow}
    onList={() => {
      sheets.requestClose("close");
    }}
    onClient={(client) => {
      void showPaired(client);
    }}
  />
{:else if sheets.sheet?.kind === "client" && sheetRow !== undefined}
  {@const row = sheetRow}
  <ClientDetailSheet
    controller={sheets}
    {row}
    status={clientStatus(row, ending === row.client)}
    {shared}
    {busy}
    {userKey}
    {now}
    editing={editing?.client === row.client ? editing.kind : undefined}
    bind:template
    retryLogout={row.logoutPending || stopped.has(row.client)}
    onunblock={() => {
      startUnblock(row);
    }}
    onreauthorize={() => {
      startReauthorize(row);
    }}
    oncanceledit={() => {
      editing = undefined;
    }}
    onapprove={approve}
    onunblockshared={unblockShared}
    onsetkind={(kind, on) => {
      setKind(row, kind, on);
    }}
    onsetdecryptall={(on) => {
      if (on) askDecryptAll(row);
      else setDecryptAll(row, false);
    }}
    onrevokegrant={(grant) => {
      revokeGrant(row, grant);
    }}
    onrevokerange={(range) => {
      revokeWholeRange(row, range);
    }}
    onrevokeall={() => void restrict(row, "revoke", "権限を取り消しました。")}
    onblock={() => {
      askBlock(row);
    }}
    onlogout={() => {
      askLogout(row);
    }}
    onretrylogout={() => void logout(row)}
  >
    {#snippet notices()}
      <!-- このアプリの通知（1.4 の `placeOf` がシートの側のもの）。鍵の前置きは付けない（今のカードの中と同じ）。 -->
      {#if error && errorFrom === row.client}<p class="error" role="alert">{error}</p>{/if}
      {#each earlier as [operationId, entry] (operationId)}
        {#if entry.client === row.client}
          <ClientNotices
            place="sheet"
            client={entry.client}
            {entry}
            single={entry.narrowedAt === undefined}
            testid="earlier-narrowing"
            busy={busy && inFlight !== undefined}
            {shared}
            {listFailed}
            onresume={resumeReapproval}
            ondiscard={discardCopy}
          />
        {/if}
      {/each}
      {#if notice && noticeFrom === row.client}<p class="success" role="status">{notice}</p>{/if}
      {#if narrowings.has(row.client)}
        <ClientNotices
          place="sheet"
          client={row.client}
          entry={narrowings.get(row.client)}
          busy={busy && inFlight !== undefined}
          {shared}
          {listFailed}
          onresume={resumeReapproval}
          ondiscard={discardCopy}
        />
      {/if}
      {#if stopped.has(row.client)}
        <p class="error" role="alert">{stopped.get(row.client)}</p>
      {/if}
      {@const own = markNotes.get(row.client)}
      {@const all = markNotes.get(ALL_MARKS)}
      {#if all !== undefined}{@render markNote(ALL_MARKS, all, false)}{/if}
      {#if own !== undefined}{@render markNote(row.client, own, false)}{/if}
    {/snippet}
  </ClientDetailSheet>
{/if}

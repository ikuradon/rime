<script lang="ts">
  // oxlint-disable import/max-dependencies, eslint/max-lines -- アプリの一覧の配線の入口。操作ごとの部品と文言の import と、縮小・切断の状態がある
  import { untrack } from "svelte";
  import { SvelteMap } from "svelte/reactivity";
  import { listenAccount } from "../../lib/ui/account-channel.ts";
  import { app } from "../../lib/ui/app.svelte.ts";
  import { LogoutStopped } from "../../lib/ui/client-logout.ts";
  import {
    approveClient,
    CancelPending,
    continueApproval,
    copySaved,
    discardUnverifiable,
    listClients,
    logoutClient,
    newerOperations,
    reapprovalOutcome,
    resumeApprovals,
    savedNarrowings,
    resumeLogouts,
    restrictClient,
    type ClientRow,
    type ClientSettings,
  } from "../../lib/ui/clients.ts";
  import {
    approvalFailureText,
    cancelText,
    DISCARD_KEPT,
    LEGACY_IN_FLIGHT,
    NEWER_COPY,
    NOT_RECORDED,
    RESIDUE,
    SAVE_UNKNOWN,
    SAVED,
    savedNote,
    STOPPED,
    STORAGE_UNREADABLE,
    STUCK,
    UNKNOWN_OUTCOME,
  } from "../../lib/ui/client-approval-text.ts";
  import { NO_META } from "../../lib/ui/client-meta.ts";
  import {
    NarrowedOnly,
    revokeRange,
    revokeScope,
    saveGrant,
    setSignKind,
    settledFailure,
    SingleUnsettled,
    unblockClient,
    type NarrowResult,
  } from "../../lib/ui/client-permissions.ts";
  import {
    clientStatus,
    cryptoGrants,
    kindSwitches,
    lastUsedText,
    SHARED_GRANT_NOTE,
    SHARED_KIND_NOTE,
    type CryptoGrant,
    kindShortName,
    largeRanges,
    type RangeSummary,
  } from "../../lib/ui/client-view.ts";
  import Icon from "../../lib/ui/components/Icon.svelte";
  import PermissionEditor from "../../lib/ui/components/PermissionEditor.svelte";
  import TemplateChoice from "../../lib/ui/components/TemplateChoice.svelte";
  import UnverifiedClient from "../../lib/ui/components/UnverifiedClient.svelte";
  import { alwaysConfirmKinds, kindLabel, kindName } from "../../lib/ui/kinds.ts";
  import { describeError, failureCode } from "../../lib/ui/messages.ts";
  import {
    describePermissions,
    formatKindRanges,
    MINIMAL_PERMISSIONS,
  } from "../../lib/ui/permissions.ts";
  import { expandTemplate, type PermissionTemplate } from "../../lib/signer/templates.ts";
  import type { Permissions } from "../../lib/policy/index.ts";
  import type { CancelReason, PendingApproval } from "../../lib/ui/client-pending.ts";
  import {
    ProvisionalUnknown,
    RESUMABLE,
    type ReapprovalState,
  } from "../../lib/ui/client-reapproval.ts";
  import { reduces } from "../../lib/ui/kind-grants.ts";
  import ConnectPanel from "../../lib/ui/components/ConnectPanel.svelte";
  import ConnectResults from "../../lib/ui/components/ConnectResults.svelte";
  import { createConnectFlow } from "../../lib/ui/connect-flow.svelte.ts";
  import { afterStartup } from "../../lib/ui/sheet/availability.ts";
  import { createSheetController } from "../../lib/ui/sheet/controller.svelte.ts";

  // 接続のシート（`/clients?sheet=connect`。古い URL の `/connect` もここへ置き換わる。docs/ui-sheets.md 3.5）。
  // 接続の状態と送信はページが持ち、シートを閉じても結果はこの一覧の上に出る（6.1 の UI-S3）。
  const connectFlow = createConnectFlow();
  const sheets = createSheetController({
    path: "/clients",
    kinds: { connect: {} },
    guard: () => (sheets.sheet?.kind === "connect" ? connectFlow.guard : null),
    available: () => afterStartup(app.phase),
  });

  let rows = $state<ClientRow[]>([]);
  let loaded = $state(false);
  let error = $state("");
  let notice = $state("");
  let busy = $state(false);
  let ending = $state<string>();
  const stopped = new SvelteMap<string, string>();
  const stoppedWithoutRow = $derived(
    [...stopped].filter(([client]) => !rows.some((row) => row.client === client)),
  );
  // 開いたフォームは、利用者に見せた行の世代に束縛する。
  let editing = $state<
    | {
        client: string;
        kind: "unblock" | "reauthorize";
        generation: number;
        /** 開始の要求の期限の基準 B（R3。フォームを開いたときの一覧の応答から。開いているあいだは更新しない）。 */
        basis: number;
        /** 承認し直しのフォームを開いたときの行（権限と接続の位置の照合、減らす編集の判定に使う）。 */
        row?: ClientRow;
      }
    | undefined
  >();
  // 権限の欄を開いているアプリ、切断の確認を出しているアプリ。
  let open = $state<string>();
  // 切断の確認は、開いた時点の行（サーバの行の世代とログ上の接続の位置）に固定する（5.6）。
  let confirming = $state<ClientRow>();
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
  type NarrowingPhase = "narrowing" | "revoked" | ReapprovalState;
  /** `narrowedAt`: 自分の revoke の確定位置。`op`: 承認し直しの手元の操作（保存が消えても、同じ操作を照合できる）。 */
  type NarrowingEntry = {
    phase: NarrowingPhase;
    narrowedAt?: number;
    op?: PendingApproval;
    reason?: CancelReason;
    residue?: boolean;
    detail?: string;
    /** 保存に写しが無い・分からない（`savedNote`）。このページのメモリの写しだけで続ける。 */
    note?: string;
    /** 保存に写しがあると確かめた（単段の操作では、一覧の更新で続くと言う。PR-3）。 */
    saved?: true;
    /** 後続を、この端末のログで確かめられないまま残った provisional の写し（利用者が片付けられる。PR-3）。 */
    stuck?: true;
  };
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
  const narrowingsWithoutRow = $derived(
    [...narrowings].filter(([client]) => !rows.some((row) => row.client === client)),
  );
  // 最後の一覧の取得に失敗した（表示している行は古いかもしれない）。
  let listFailed = $state(false);

  // 版 2 の解除で選ぶテンプレート（既定は最小）。
  let template = $state<PermissionTemplate>("minimal");
  let now = $state(0);
  const active = $derived(rows.filter((row) => !clientStatus(row, false).ended));
  const ended = $derived(rows.filter((row) => clientStatus(row, false).ended));

  function settings(): ClientSettings | undefined {
    const account = app.account;
    if (account === undefined) return undefined;
    return {
      api: account.api,
      log: account.log,
      accountId: account.accountId,
      signerKey: account.identity.signer.groupKey,
    };
  }

  async function readRows(current: ClientSettings): Promise<void> {
    try {
      rows = await listClients(current);
      listFailed = false;
      now = current.api.now();
      closeStaleConfirmation();
      for (const row of rows) {
        if (row.session?.state === "logged_out" || row.session?.state === "blocked")
          stopped.delete(row.client);
      }
    } catch (cause) {
      listFailed = true;
      error ||= describeError(cause);
    } finally {
      loaded = true;
    }
  }

  /** 確認を開いたあとで、同じアプリの接続が変わっていたら（切断・再接続・block など）確認を閉じる。 */
  function closeStaleConfirmation(): void {
    const shown = confirming;
    if (shown === undefined) return;
    const latest = rows.find((row) => row.client === shown.client);
    if (
      latest?.session?.generation === shown.session?.generation &&
      latest?.session?.state === shown.session?.state &&
      latest?.connectionSeq === shown.connectionSeq &&
      latest?.blocked === shown.blocked
    )
      return;
    confirming = undefined;
    notice = "";
    error ||=
      "このアプリの接続が変わったため、切断の確認を閉じました。一覧を確かめてから、もう一度操作してください。";
  }

  const outcomeKey = (client: string, narrowedAt: number) => `${client}:${narrowedAt}`;

  /**
   * 中断した承認を再開する（操作のあと・一覧の更新・同期・「承認し直しを続ける」のすべての入口）。
   * 保存した 2 段の縮小の承認し直しは、保存の client と narrowedAt から対象を復元し（M3）、再開の一件ごとの結果を
   * 同じ操作に結び付けて、縮小の様子に反映する。
   */
  async function continueApprovals(current: ClientSettings): Promise<void> {
    // 保存を読めなくても、メモリの cancel の照合と取り消しへ進む（R5）。保存が分からないあいだ、http・confirm は
    // 進めない（承認の流れが storage_failed で止める）。
    if (!restoreSaved(current)) error ||= STORAGE_UNREADABLE;
    // 自分の承認し直しの、再開の一件ごとの結果（null は確定を確かめた）。ほかの承認は、従来どおり一つの通知にまとめる。
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- この呼び出しの中だけの集計で、描画に使わない
    const outcomes = new Map<string, { op: PendingApproval; failure: unknown }>();
    let others = 0;
    let otherFailure: unknown;
    try {
      await resumeApprovals(current, (op, failure) => {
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
    if (others > 0) notice ||= "中断していた承認を完了しました。";
    if (otherFailure !== undefined)
      error ||= `中断していた承認を完了できませんでした。${approvalFailureText(otherFailure, !shared) ?? describeError(otherFailure)}`;
    await settleNarrowings(current, outcomes);
    await settleEarlier(current, outcomes);
  }

  /** 保存した 2 段の縮小の承認し直しと、新しい版の写しの数を読む。保存を読めなければ false（何も変えない）。 */
  function restoreSaved(current: ClientSettings): boolean {
    let saved: PendingApproval[];
    try {
      saved = savedNarrowings(current);
      newer = newerOperations(current).length;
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
    return entry.narrowedAt === undefined && copySaved(current, held) !== true;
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
      phase = await reapprovalOutcome(current, outcome.op, outcome.failure);
    else if (
      SAVED_PHASES.has(entry.phase) &&
      entry.op !== undefined &&
      fromMemory(current, entry)
    ) {
      const held = entry.op;
      failure = await continueApproval(current, held).then(
        () => null,
        (cause: unknown) => cause,
      );
      phase = failure === null ? "reapproved" : await reapprovalOutcome(current, held, failure);
    } else if (SAVED_PHASES.has(entry.phase) && entry.op !== undefined)
      phase = await reapprovalOutcome(current, entry.op);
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
        single && op !== undefined ? () => copySaved(current, op) : undefined,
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

  function showLogoutFailure(cause: unknown): void {
    const message = `ログアウトを完了できませんでした。${describeError(cause)}`;
    if (cause instanceof LogoutStopped && cause.code !== "conflict") {
      stopped.set(
        cause.client,
        message +
          " 一覧から再試行できます。接続アプリ側に切断操作があれば、そちらからも切断できます。",
      );
    } else {
      error ||= message;
    }
  }

  async function reload(): Promise<void> {
    const current = settings();
    if (current === undefined || busy) return;
    busy = true;
    error = "";
    try {
      await continueApprovals(current);
      try {
        const results = await resumeLogouts(current);
        for (const result of results) {
          if (result.status === "failed") showLogoutFailure(result.cause);
        }
        if (results.some((result) => result.status === "completed"))
          notice = "中断していたログアウトを完了しました。";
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
    const wake = () => {
      if (document.visibilityState === "visible") void reload();
    };
    const stop = listenAccount(["sync"], wake);
    document.addEventListener("visibilitychange", wake);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", wake);
    };
  });

  async function run(
    action: (current: ClientSettings) => Promise<void>,
    done: string,
    logout?: string,
    narrows?: string,
  ): Promise<void> {
    const current = settings();
    if (current === undefined || busy) return;
    busy = true;
    // 前の操作について言い切った様子は、新しい操作で消す。保存した承認し直し（続けられるもの）は残す（M3）。
    for (const [client, entry] of narrowings)
      if (!SAVED_PHASES.has(entry.phase)) narrowings.delete(client);
    for (const [operationId, entry] of earlier)
      if (!SAVED_PHASES.has(entry.phase)) earlier.delete(operationId);
    if (narrows !== undefined) {
      // 同じアプリの前の操作がまだ続けられるなら、操作ごとに退けて、照合と取り消しを続ける（上書きしない）。
      setNarrowing(narrows, { phase: "narrowing" });
    }
    ending = logout;
    // 確認（切断）は押した時点で使い終わる。失敗したら、一覧の再試行から操作し直す。
    confirming = undefined;
    if (logout !== undefined) stopped.delete(logout);
    error = "";
    notice = "";
    try {
      await action(current);
      notice = done;
      editing = undefined;
      // 縮小の結果は action が決める（`narrowed`）。決めなかったら、縮小中の表示を消す。
      clearProgress(narrows);
    } catch (cause) {
      clearProgress(narrows);
      showFailure(cause, logout);
    } finally {
      // 操作のあとの再開や読み直しが失敗しても、画面の busy は必ず解く（取り消しを続ける・一覧の更新を残す）。
      try {
        if (logout === undefined) await continueApprovals(current);
        await readRows(current);
      } catch (cause) {
        error ||= describeError(cause);
      } finally {
        ending = undefined;
        busy = false;
      }
    }
  }

  /** 操作の失敗を出す。承認の結果の文（5.1.1 の表）は、この操作について確かめたことだけを言う。 */
  function showFailure(cause: unknown, logout: string | undefined): void {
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
    } else showLogoutFailure(cause);
  }

  // 版 1 では、block・取り消しの確定に、確定の前に許可した処理が終わりうることを添える（5.1.1 の既知の制限）。
  const restrict = (row: ClientRow, effect: "block" | "revoke", done: string) =>
    run(
      (current) => restrictClient(current, row.client, effect, row.session?.generation ?? 0),
      shared ? done : `${done}${LEGACY_IN_FLIGHT}`,
    );

  const logout = (row: ClientRow) =>
    run((current) => logoutClient(current, row), "ログアウトしました。", row.client);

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
      async (current) => {
        if (target.kind === "reauthorize" && shown !== undefined)
          narrowed(target.client, await saveGrant(current, shown, permissions));
        else if (target.kind === "unblock")
          // 単段の操作（PR-3）: 仮記録を書いた手元の操作を受け取り、保存を書けなくても、このページで続けられる。
          await unblockClient(current, target.client, permissions, {
            generation: target.generation,
            basis: target.basis,
          });
        else
          await approveClient(current, target.client, target.kind, permissions, {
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
      async (current) => narrowed(row.client, await revokeRange(current, row, range)),
      `旧版の範囲 kind ${range.from}-${range.to} を取り消しました。`,
      undefined,
      row.client,
    );
  }

  /** 保留中の承認し直しを、その場で続ける（N2）。結果は再開が書いた記録から決める。 */
  async function resumeReapproval(): Promise<void> {
    const current = settings();
    if (current === undefined || busy) return;
    busy = true;
    error = "";
    notice = "";
    try {
      await continueApprovals(current);
      await readRows(current);
    } finally {
      busy = false;
    }
  }

  /**
   * 後続を、この端末のログで確かめられないまま残った provisional の写しを、利用者の明示の操作で片付ける（PR-3）。
   * 権限ログには書かず、許可は変えない。承認の流れが Web Lock の下で読み直し、片付けてよいと確かめたときだけ写しを消す。
   * 消したら、この操作の結果は「確かめられない」とだけ言う。消さなかったら、写しを保ち、片付けなかったことだけを言う（承認・取り消しは進めない）。
   */
  async function discardCopy(client: string, op: PendingApproval | undefined): Promise<void> {
    const current = settings();
    if (current === undefined || op === undefined || busy) return;
    busy = true;
    error = "";
    notice = "";
    try {
      if (await discardUnverifiable(current, op)) {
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
      }
      await readRows(current);
    } finally {
      busy = false;
    }
  }

  /** 版 2 の解除: 選んだテンプレートを、接続と同じ `expandTemplate` で展開して承認し直す。 */
  function unblockShared(): void {
    const target = editing;
    if (target === undefined) return;
    const chosen = template;
    void run(async (current) => {
      await unblockClient(current, target.client, expandTemplate(chosen, null), {
        generation: target.generation,
        basis: target.basis,
      });
    }, "ブロックを解除しました。");
  }

  function setKind(row: ClientRow, kind: number, on: boolean): void {
    void run(
      (current) => setSignKind(current, row, kind, on),
      on
        ? `「${kindName(kind)}」を確認なしで署名するようにしました。`
        : `「${kindName(kind)}」を、署名のたびに確認するようにしました。`,
    );
  }

  function revokeGrant(row: ClientRow, grant: CryptoGrant): void {
    void run(
      (current) => revokeScope(current, row.client, { method: grant.method, peer: grant.peer }),
      `「${grant.title}」の許可を取り消しました。次に頼まれたときに、また確認します。`,
    );
  }

  // 共有（API 版 2）か、従来（版 1。既定）か。判断の仕組みが違うので、説明も分ける。
  const shared = $derived(app.account?.api.protocol === 2);
  const userKey = $derived(app.account?.identity.user.groupKey ?? "");

  function short(key: string): string {
    return `${key.slice(0, 8)}…${key.slice(-6)}`;
  }
</script>

<svelte:head>
  <title>アプリ | Rime</title>
</svelte:head>

<main>
  <h1>接続アプリ</h1>
  {#if sheets.pageNotice !== null}
    <p class="notice" role="status">{sheets.pageNotice}</p>
  {/if}

  {#if app.phase !== "ready"}
    <p class="notice">登録済みの端末でだけ使えます。</p>
  {:else}
    <p class="lead">
      あなたの署名を使えるアプリ（Nostr
      クライアント）です。名前やサイトはアプリの申告で、確かめられていません。
    </p>
    {#if error}<p class="error" role="alert">{error}</p>{/if}
    {#snippet narrowingNotice(
      client: string,
      withName: boolean,
      entry: NarrowingEntry | undefined = narrowings.get(client),
      testid = "narrowing",
    )}
      {@const phase = entry?.phase}
      {@const name = withName ? `${short(client)} ` : ""}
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
              残す許可の承認し直しは、まだ確定していません{entry?.detail
                ? `（${entry.detail}）`
                : ""}。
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
            <button type="button" disabled={busy} onclick={resumeReapproval}>
              承認し直しを続ける
            </button>
            {#if entry?.stuck === true}
              <button
                type="button"
                class="secondary"
                disabled={busy}
                onclick={() => discardCopy(client, entry.op)}
              >
                この記録を片付ける
              </button>
            {/if}
          </div>
        {:else if phase === "cancelling" || phase === "expired"}
          <div class="actions">
            <button type="button" disabled={busy} onclick={resumeReapproval}>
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
    {#each narrowingsWithoutRow as [client] (client)}
      {@render narrowingNotice(client, true)}
    {/each}
    {#snippet singleNotice(client: string, entry: NarrowingEntry)}
      <!-- 単段の操作（kind の ON・block の解除・広げる編集）の、操作に結び付けた通知。このページのメモリの写しで続け、
           保存にもあると確かめたときだけ、一覧の更新（保存からの再開）でも続くと言う（PR-3、L73）。2 段の縮小の
           取り消し（1 段目）は書いていない。 -->
      {@const phase = entry.phase}
      {@const saving = entry.saved === true ? SAVED : (entry.note ?? "")}
      <div data-testid="earlier-narrowing" data-phase={phase} data-client={client}>
        {#if phase === "paused" || phase === "unconfirmed"}
          <p class="warning" role="status">
            {short(client)} この操作は、まだ確定していません{entry.detail
              ? `（${entry.detail}）`
              : ""}。{saving}
          </p>
          {#if entry.stuck === true}
            <p class="muted small" data-testid="stuck">{STUCK}</p>
          {/if}
          <div class="actions">
            <button type="button" disabled={busy} onclick={resumeReapproval}>
              この操作を続ける
            </button>
            {#if entry.stuck === true}
              <button
                type="button"
                class="secondary"
                disabled={busy}
                onclick={() => discardCopy(client, entry.op)}
              >
                この記録を片付ける
              </button>
            {/if}
          </div>
        {:else if phase === "cancelling" || phase === "expired"}
          <p class="warning" role="status">
            {short(client)}
            {cancelText(entry.reason ?? (phase === "expired" ? "expired" : "conflict"))}{saving}
          </p>
          <div class="actions">
            <button type="button" disabled={busy} onclick={resumeReapproval}>
              取り消しを続ける
            </button>
          </div>
        {:else if phase === "reapproved"}
          <p class="success" role="status">{short(client)} この操作は確定しました。</p>
        {:else if phase === "stopped"}
          <p class="warning" role="status">
            {short(client)}
            {STOPPED}{shared ? "" : LEGACY_IN_FLIGHT}
          </p>
        {:else if phase === "not_recorded"}
          <p class="warning" role="status">{short(client)} {NOT_RECORDED}</p>
        {:else if phase === "newer"}
          <p class="warning" role="status">{short(client)} {NEWER_COPY}</p>
        {:else}
          <p class="warning" role="status">{short(client)} {UNKNOWN_OUTCOME}</p>
        {/if}
        {#if entry.residue === true && phase !== "stopped" && phase !== "reapproved"}
          <p class="warning" role="status" data-testid="residue">{RESIDUE}</p>
        {/if}
      </div>
    {/snippet}
    {#each earlier as [operationId, entry] (operationId)}
      <!-- 同じアプリの次の操作で退けた、前の操作（操作ごと。まだ続けられる）。単段の操作のメモリの写しも、ここに出す。 -->
      {#if entry.narrowedAt === undefined}
        {@render singleNotice(entry.client, entry)}
      {:else}
        {@render narrowingNotice(entry.client, true, entry, "earlier-narrowing")}
      {/if}
    {/each}
    {#each stoppedWithoutRow as [client, message] (client)}
      <p class="error" role="alert">{short(client)} {message}</p>
    {/each}
    {#if newer > 0}<p class="warning" role="status" data-testid="newer-copies">{NEWER_COPY}</p>{/if}
    {#if notice}<p class="success" role="status">{notice}</p>{/if}
    {#if sheets.sheet?.kind !== "connect"}
      <ConnectResults flow={connectFlow} onOpen={() => void sheets.open("connect")} />
    {/if}
    <div class="actions">
      <button type="button" onclick={() => void sheets.open("connect")}>アプリをつなぐ</button>
      <button type="button" class="secondary" onclick={reload} disabled={busy}>
        一覧を更新する
      </button>
    </div>

    {#if !loaded}
      <p role="status">読み込んでいます…</p>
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
            {:else if status.id === "reauthorize"}<Icon name="warn" size="s" />
            {:else if status.id === "syncing" || status.id === "logging_out"}<Icon
                name="refresh"
                size="s"
              />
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
          {:else if row.permissions !== undefined}
            <p class="kv">
              <span class="kv-key">確認なしで許すこと</span>
              <span class="kv-val">{describePermissions(row.permissions)}</span>
            </p>
          {/if}
        {/if}
        {#if narrowings.has(row.client)}
          {@render narrowingNotice(row.client, false)}
        {/if}
        {#if stopped.has(row.client)}
          <p class="error" role="alert">{stopped.get(row.client)}</p>
        {/if}

        {#if editing?.client === row.client && editing.kind === "unblock"}
          {#if shared}
            <TemplateChoice requested={null} showClaims={false} bind:template />
            <div class="actions">
              <button type="button" disabled={busy} onclick={unblockShared}>
                解除して承認する
              </button>
              <button type="button" class="secondary" onclick={() => (editing = undefined)}>
                やめる
              </button>
            </div>
          {:else}
            <PermissionEditor
              initial={MINIMAL_PERMISSIONS}
              submitLabel="解除して承認する"
              {busy}
              onsubmit={approve}
              oncancel={() => {
                editing = undefined;
              }}
            />
          {/if}
        {:else if editing?.client === row.client}
          <PermissionEditor
            initial={row.permissions !== undefined && row.permissions.methods.length > 0
              ? row.permissions
              : MINIMAL_PERMISSIONS}
            submitLabel="この権限にする"
            {busy}
            onsubmit={approve}
            oncancel={() => {
              editing = undefined;
            }}
          />
        {:else if confirming?.client === row.client}
          {@const target = confirming}
          <div class="strong" role="group" aria-labelledby={`end-${row.client}`}>
            <p class="hd" id={`end-${row.client}`}>
              <Icon name="unlink" />このアプリを切断しますか？
            </p>
            <p>
              このアプリからの署名の依頼を止め、サーバの記録も切断にします。つなぎ直すには、あらためて承認が必要です。
            </p>
          </div>
          <div class="actions">
            <!-- 確認を開いたときの行を渡す（更新で新しい接続に変わっていても、その接続は切らない）。 -->
            <button type="button" class="danger" disabled={busy} onclick={() => logout(target)}>
              切断する
            </button>
            <button type="button" class="secondary" onclick={() => (confirming = undefined)}>
              やめる
            </button>
          </div>
        {:else}
          <div class="actions">
            {#if row.blocked}
              <button
                type="button"
                disabled={busy}
                onclick={() => {
                  template = "minimal";
                  editing = {
                    client: row.client,
                    kind: "unblock",
                    generation: row.session?.generation ?? 0,
                    basis: row.startBasis,
                  };
                }}
              >
                ブロックを解除する
              </button>
            {:else}
              {#if status.id === "connected"}
                <button
                  type="button"
                  class="secondary"
                  aria-expanded={open === row.client}
                  aria-controls={`perm-${row.client}`}
                  disabled={busy}
                  onclick={() => (open = open === row.client ? undefined : row.client)}
                >
                  権限
                </button>
              {/if}
              {#if row.logoutPending || stopped.has(row.client)}
                <button type="button" class="secondary" disabled={busy} onclick={() => logout(row)}>
                  切断を再試行する
                </button>
              {:else if row.session?.state === "known" && status.id !== "logging_out"}
                <button
                  type="button"
                  class="danger"
                  disabled={busy}
                  onclick={() => (confirming = $state.snapshot(row))}
                >
                  切断
                </button>
              {/if}
              {#if status.id !== "connected"}
                <button
                  type="button"
                  class="danger"
                  disabled={busy}
                  onclick={() => restrict(row, "block", "ブロックしました。")}
                >
                  ブロックする
                </button>
              {/if}
            {/if}
          </div>
        {/if}

        {#if open === row.client && status.id === "connected" && editing === undefined && confirming?.client !== row.client}
          <section class="perm-panel" id={`perm-${row.client}`} aria-label="このアプリの権限">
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
                        setKind(row, item.kind, on);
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
                      onclick={() => revokeWholeRange(row, range)}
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
                        onclick={() => revokeGrant(row, grant)}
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
                <button
                  type="button"
                  class="secondary"
                  disabled={busy}
                  onclick={() =>
                    (editing = {
                      client: row.client,
                      kind: "reauthorize",
                      generation: row.session?.generation ?? 0,
                      basis: row.startBasis,
                      row: $state.snapshot(row),
                    })}
                >
                  詳しく設定する
                </button>
              </div>
            {/if}
            <div class="actions">
              <button
                type="button"
                class="secondary"
                disabled={busy}
                onclick={() => restrict(row, "revoke", "権限を取り消しました。")}
              >
                すべての許可を取り消す
              </button>
              <button
                type="button"
                class="danger"
                disabled={busy}
                onclick={() => restrict(row, "block", "ブロックしました。")}
              >
                ブロックする
              </button>
            </div>
          </section>
        {/if}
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

{#if sheets.sheet?.kind === "connect"}
  <ConnectPanel
    controller={sheets}
    flow={connectFlow}
    onList={() => {
      sheets.requestClose("close");
    }}
  />
{/if}

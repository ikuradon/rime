<script lang="ts">
  // oxlint-disable eslint/max-lines -- The repair screen keeps every phase of one round, including the L129 hold.
  // F9 の復旧（docs/i6-log-repair.md）。キットで X を確かめた後の、開始・対象の確認と同意・失効・新しいブラウザへの
  // 引継ぎ。画面の文は lib/ui/repair-text.ts（L73）。N は公開まで端末一覧を読めないので、一覧はこのキットが読む。
  import { onDestroy, onMount } from "svelte";
  import { RecoveryChannel } from "../../../web/src/lib/account/recovery-channel.ts";
  import { recoveryError, webOrigin } from "../../../web/src/lib/account/recovery-runtime.ts";
  import {
    cancelOutcomeUnknown,
    pendingKitRevocation,
    pendingOrActive,
    sameRepairRound,
    takeoverOutcomeUnknown,
    type RepairBegin,
    type RepairFound,
    type RepairKit,
    type RepairTakeover,
    type RepairTarget,
  } from "../../../web/src/lib/account/repair-kit.ts";
  import {
    RepairActivationConflict,
    sendRepair,
    type RepairStep,
  } from "../../../web/src/lib/account/repair-flow.ts";
  import { ApiFailure, opId } from "../../../web/src/lib/api/index.ts";
  import { RepairRoundAbsent } from "../../../web/src/lib/sync/repair-control.ts";
  import {
    REPAIR_BROWSER_NOT_RETIRED,
    REPAIR_CANCEL_REFUSED,
    REPAIR_CANCEL_UNKNOWN,
    REPAIR_CANCELLED,
    REPAIR_CANCELLED_RESTART,
    REPAIR_CONFIRM_FINAL,
    REPAIR_CONFIRM_SELF,
    REPAIR_CONFIRM_TARGETS,
    REPAIR_ENDED,
    REPAIR_EXPIRED_KITS,
    REPAIR_KIT_TARGET,
    REPAIR_OVERDUE,
    REPAIR_OVERDUE_MS,
    REPAIR_OWN_ROUND,
    REPAIR_OWNER_NOTICE,
    REPAIR_REVOKE_STORED,
    REPAIR_REVOKE_UNKNOWN,
    REPAIR_REVOKED,
    REPAIR_ROUND_UNCONFIRMED,
    REPAIR_STOPPED,
    REPAIR_TAKEN_OVER,
    REPAIR_TAKEN_OVER_UNCONFIRMED,
    REPAIR_TAKEOVER_OWN_ROUND,
    REPAIR_TAKEOVER_REFUSED,
    REPAIR_TAKEOVER_UNKNOWN,
    REPAIR_UNUSABLE,
    repairInProgress,
    repairOccupied,
    repairReservation,
  } from "../../../web/src/lib/ui/repair-text.ts";
  import { RepairUnavailable } from "../../../web/src/lib/sync/repair-diagnosis.ts";

  let { kit }: { kit: RepairKit } = $props();

  type LogRepairRound = RepairBegin["round"];
  type DeviceList = Awaited<ReturnType<RepairKit["list"]>>;

  type Phase =
    | "diagnosed"
    | "own"
    | "other"
    | "takenOver"
    | "revoked"
    | "continuing"
    | "published"
    | "ended"
    | "cancelled"
    | "stopped"
    | "unusable";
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
  /**
   * 照会した回（別のキットの回、または開き直した開始したキット自身の回）が、照会の応答の時点で段階 U の保留に
   * あった（期限の後もサーバが示した。`RepairFound.held`）。端末の時計だけでは切り替えない。
   */
  let held = $state(false);
  /** 照会した回の範囲（S と D）の外に、このキットがある（`RepairFound.outside`）。 */
  let outside = $state(false);
  /** 照会した回を占有しているのは、このキット自身（`RepairFound.mine`）。 */
  let mine = $state(false);
  /**
   * 表示している回が段階 U の保留にあると、この端末が初めて観測した時刻（端末自身の時計）。回が変わったら捨て、
   * 新しく確認した回を起点にする。
   */
  let observed = $state<number>();
  /** 中止か交代を処理している（送る直前の照会と POST の間）。期限の照会の応答で画面を変えない。 */
  let cancelling = false;
  /** 期限に達した通常の回を、同じ回の照会で確かめ直している（一度だけ）。 */
  let rechecking = false;
  /**
   * 期限の照会が、回が無いこと（`available`）も今の回も確かめられなかった（HTTP 409、照会に合わない応答、読めない
   * 応答、通信の失敗など）。終了も占有も言わず、利用者の操作で照会し直す段階に留める（自動では繰り返さない。L73）。
   * この間は「今の回を確かめる」だけを出す（中止・交代・このキットの回の対象の確認は出さない。以前の中止・交代の
   * 拒否の文も消す）。
   */
  let recheckUnconfirmed = $state(false);
  /** 回の中止の後、前の新しいブラウザの窓が保存を片付けたと応えなかった。 */
  let notRetired = $state(false);
  let clock = $state(performance.now());
  /** 中止が拒否された（L129 の行。理由は推測で示さない）。 */
  let refused = $state(false);
  /**
   * 送ったが応答を確かめられなかった中止（同じ本文と op_id で送り直す）。照会で確かめた回（`found`）があれば、
   * その回の保留の有無で受付と終了を分ける。
   */
  type PendingCancel = { round: LogRepairRound; operation: string; found?: RepairFound };
  let pendingCancel = $state.raw<PendingCancel>();
  /**
   * 送ったが応答を確かめられなかった交代（同じ本文と op_id で送り直す）。結果が分かるまで、期限の照会や再確認で
   * 画面を変えない（L73）。
   */
  let pendingTakeover = $state.raw<RepairTakeover>();
  /** 交代を送らなかった（送る直前の照会の失敗）か、サーバが交代を拒否した。理由は推測で示さない。 */
  let takeoverRefused = $state(false);
  /**
   * サーバが確定した交代の新しい回の ID（前の回はサーバが同じ確定の中で中止した）。今の回の状態は、確定の後の新しい
   * 照会で確かめる（`confirmTakeover`）。
   */
  let tookOver = $state<string>();
  /**
   * 結果が分からない交代の確かめで、このキット自身の別の回（交代の ID と違う）が占有していると照会で確かめた。
   * 元の交代が確定してから閉じたのか、確定しなかったのかは分からないので、控え（同じ本文と op_id）は残し、その回を
   * このキットの回として示す。確かめだけの段階では中止を出さない。
   */
  let ownRoundSeen = $state(false);
  /** 結果が分からない交代の、期限の後の読み取りだけの照会をした（控えごとに一度だけ自動で行う）。 */
  let takeoverRechecked = false;
  /** 中止の応答の後、このキットで新しい回を始められると照合できた。 */
  let restartable = $state(false);
  let now = $state(0);
  let channel: RecoveryChannel | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  const reservation = $derived(
    list === undefined ? undefined : pendingKitRevocation(list, kit.key, now),
  );
  const remaining = $derived(round === undefined ? 0 : Math.max(0, round.expires_at - now));
  const overdue = $derived(observed !== undefined && clock - observed >= REPAIR_OVERDUE_MS);
  const authors = $derived(targets.filter((target) => target.reason === "author"));
  const descendants = $derived(targets.filter((target) => target.reason === "descendant"));
  /**
   * 原子的な交代を出せるキット（docs/i6-log-repair.md「別の根拠による中止・交代」）。照会した別のキットの通常の回で、
   * このキットが P の recoverer（サーバが照会に答えた）、認証済みの一覧で有効、回の T の外。保留の回は交代できない
   * （サーバは保留中の交代を受け付けない）。結果が不明の交代があれば、その再送だけを出す。
   */
  /**
   * 照会した回が、このキット自身の保留でない回（サーバが `kit` でこのキットと答えた）。送る前の照会（交代・中止）や
   * 期限の照会がこの回を返したときは「別のキット」の回として示さず、中止も出さない（L73）。中止は、対象の確認の
   * 画面で自分の回として示してから行う。
   */
  const ownShown = $derived(mine && !held);
  const takeoverOffered = $derived(
    phase === "other" &&
      pendingCancel === undefined &&
      !recheckUnconfirmed &&
      (pendingTakeover !== undefined ||
        (!held && outside && !mine && list !== undefined && pendingOrActive(list, kit.key, now))),
  );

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
      clock = performance.now();
      // 照会した通常の回が期限に達した。表示は端末の時計で切り替えず、同じ回をサーバに照会し直す。結果が分からない
      // 中止がある間は照会し直さない（同じ中止の再送で結果を確かめる。L73）。
      if (
        phase === "other" &&
        !held &&
        remaining === 0 &&
        !busy &&
        !rechecking &&
        !recheckUnconfirmed &&
        pendingCancel === undefined &&
        pendingTakeover === undefined
      ) {
        rechecking = true;
        void recheckOther();
      }
      // 結果が分からない交代の置き換える回が期限に達した。送り直さずに一度だけ今の回を照会し、その回がなお保留で
      // 占有しているなら（交代は確定していない）保留の表示と保留中の中止に進める（期限の前の保留は区別できない）。
      if (
        phase === "other" &&
        pendingTakeover !== undefined &&
        !takeoverRechecked &&
        remaining === 0 &&
        !busy
      ) {
        takeoverRechecked = true;
        recheckTakeover();
      }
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
        // 新しく示す回への中止・交代は、新しい本文と op_id で送る（前の回の再送にしない）。
        pendingCancel = undefined;
        pendingTakeover = undefined;
        tookOver = undefined;
        showBegun(begun, begun.kind === "own" ? await kit.list() : undefined);
      } finally {
        status = "";
      }
    });
  }

  /**
   * 開始・交代の応答の回を示す。自分の回なら対象の確認と同意へ（`current` はその後に読んだ認証済みの一覧）、別の回
   * （保留を含む）なら照会した回の表示へ。
   */
  function showBegun(begun: RepairBegin, current: DeviceList | undefined) {
    if (begun.kind === "other") {
      showOther(begun);
      return;
    }
    if (current === undefined) return;
    round = begun.round;
    targetCount = begun.targetCount;
    expired = begun.expiredKits;
    storedRevoke = begun.storedRevoke;
    unknownRevoke = false;
    list = current;
    targets = kit.targets(list);
    confirmSelf = false;
    confirmFinal = false;
    phase = "own";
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

  /**
   * 照会した別のキットの回、または段階 U の保留にある回（開始したキット自身の回を含む）を表示する。保留を初めて
   * 観測した時刻から 30 分を測り、中止は送る直前の照会で同じ回の保留を確かめてから送る（`cancel`）。
   */
  function showOther(found: RepairFound) {
    if (phase !== "other" || round === undefined || !sameRepairRound(round, found.round))
      observed = undefined;
    if (pendingCancel !== undefined && !sameRepairRound(pendingCancel.round, found.round))
      pendingCancel = undefined;
    if (pendingTakeover !== undefined && !sameRepairRound(pendingTakeover.replace, found.round))
      pendingTakeover = undefined;
    round = found.round;
    targetCount = found.targetCount;
    held = found.held;
    outside = found.outside;
    mine = found.mine;
    takeoverRefused = false;
    ownRoundSeen = false;
    recheckUnconfirmed = false;
    if (held) observed ??= performance.now();
    else observed = undefined;
    refused = false;
    phase = "other";
  }

  /**
   * 期限の照会の応答を画面に反映しない場合。中止の処理中（照会と POST の間）と結果が不明の間は、先に始めた照会が
   * 返っても、再送の控え・示している回・画面を変えない（L73。同じ中止の再送で結果を確かめる）。
   */
  function stale(shown: LogRepairRound | undefined): boolean {
    return (
      cancelling ||
      pendingCancel !== undefined ||
      pendingTakeover !== undefined ||
      phase !== "other" ||
      round !== shown
    );
  }

  /**
   * 期限に達した通常の回を照会し直す。同じ回が保留で返れば保留の表示に、別の回ならその回の表示に進む。終了に進むのは、
   * 照会にサーバが読める `available` で答えた（回が無い。`RepairRoundAbsent`）ときだけ。サーバの規則の不一致を
   * 確かめたら既存の更新の案内に進む。HTTP 409（規則の更新・head の不一致など）、照会に合わない応答、読めない応答、
   * 通信の失敗では、回が続いているかを言えないので、終了も占有も言わずに確かめ直しだけを出す（理由は推測で示さない。
   * L73。`confirmTakeover` と同じ根拠）。それ以外の失敗は、根拠がそろわないので停止に戻す。
   */
  async function recheckOther() {
    const shown = round;
    try {
      if (shown === undefined) return;
      const found = await kit.discover();
      // 照会の間に中止を送って結果が分からなくなった、または表示が変わった。この応答で画面を上書きしない。
      if (stale(shown)) return;
      if (sameRepairRound(found.round, shown) && !found.held) {
        recheckUnconfirmed = false;
        return;
      }
      showOther(found);
    } catch (cause) {
      if (stale(shown)) return;
      if (cause instanceof RepairRoundAbsent) phase = "ended";
      else if (cause instanceof RepairUnavailable) fail(cause);
      else if (cause instanceof ApiFailure) {
        // 以前の中止・交代の拒否は、前に示した回への操作の結果。確かめ直しだけの画面には持ち越さない。
        refused = false;
        takeoverRefused = false;
        recheckUnconfirmed = true;
      } else phase = "stopped";
    } finally {
      rechecking = false;
    }
  }

  /** 期限の照会で確かめられなかった回を、利用者の操作で照会し直す（送るものは無い）。 */
  function recheckAgain() {
    if (busy || rechecking) return;
    rechecking = true;
    void run(async () => {
      status = "今の回を確かめています。";
      try {
        await recheckOther();
      } finally {
        status = "";
      }
    });
  }

  /**
   * 中止。送る前と後で、確かめたことだけで画面を進める（L73）。
   * - 結果が分からなかった中止（`pendingCancel`）は、同じ本文と op_id で送り直して確かめる（サーバは保存済みの応答を返す）。
   * - どの回も（別のキットの通常の回・保留の回、開始したキット自身の回）、送る直前に照会する（#167 と同じ根拠:
   *   照会の前の server_time とその後の照会）。照会に失敗したら送らない。別の回（ID か世代が違う）や、別のキットの
   *   回で保留の有無が変わったなら、送らずにその回を示す。同じ回なら照会が返した本文を送り、保留なら受付の文（L129）、
   *   保留でなければ終了に進む。
   */
  function cancel() {
    const shown = round;
    if (shown === undefined) return;
    const pending = pendingCancel;
    const ownScreen = phase !== "other";
    const shownHeld = held;
    void run(async () => {
      status = "この復旧を中止しています。";
      refused = false;
      takeoverRefused = false;
      cancelling = true;
      try {
        if (pending !== undefined) {
          // 再送の案内からは、結果が分からない中止（同じ本文と op_id）だけを送る。示している回が違えば
          // （新しく別の回が示された）、何も送らずに控えを捨てる。その回の中止は改めて押されてから送る。
          if (sameRepairRound(pending.round, shown)) await sendCancel(pending);
          else pendingCancel = undefined;
          return;
        }
        let found: RepairFound;
        try {
          found = await kit.discover();
        } catch {
          // 保留かどうかを確かめられなかった。中止は送っていない（理由は推測で示さない）。
          refused = true;
          return;
        }
        if (!sameRepairRound(found.round, shown) || (!ownScreen && found.held !== shownHeld)) {
          // 表示した回ではない（または保留の有無が変わった）。送らずに、照会した回を示して利用者の操作を待つ。
          showOther(found);
          return;
        }
        await sendCancel({ round: found.round, operation: opId(), found });
      } finally {
        cancelling = false;
        status = "";
      }
    });
  }

  /**
   * 中止を送り、応答で画面を進める。成功は、保留と確かめた回なら受付（L129）、それ以外は終了。サーバの明示の拒否は
   * 拒否の文（保留の回は保留の表示に移る。開始したキットの通常の回は今までどおりの誤りの表示）。応答を確かめられない
   * 失敗（通信の途絶、503、壊れた応答など）は結果不明として、同じ要求の再送を待つ。
   */
  async function sendCancel(request: PendingCancel) {
    try {
      await kit.cancel(request.round, request.operation);
    } catch (cause) {
      if (cancelOutcomeUnknown(cause)) {
        pendingCancel = request;
        return;
      }
      pendingCancel = undefined;
      if (request.found?.held === true) {
        showOther(request.found);
        refused = true;
        return;
      }
      if (phase === "other") {
        refused = true;
        return;
      }
      throw cause;
    }
    pendingCancel = undefined;
    if (request.found?.held === true) await cancelled(request.found.outside);
    else phase = "ended";
  }

  /**
   * 原子的な交代（docs/i6-log-repair.md「別の根拠による中止・交代」）。照会した別のキットの通常の回の中止と、この
   * キットの新しい回の開始を一つの要求で送る。中止（`cancel`）と同じ作法で、確かめたことだけで画面を進める（L73）。
   * - 結果が分からなかった交代（`pendingTakeover`）は、同じ本文と op_id で送り直して確かめる（サーバは保存済みの応答を
   *   返す）。示している回が違えば、何も送らずに控えを捨てる。
   * - 送る直前に照会する（#167 と同じ根拠: 照会の前の server_time とその後の照会）。照会に失敗したら送らない。別の回
   *   （ID か世代が違う）、保留に変わった回、交代できない回（自分の回、T の内）なら、送らずに照会した回を示す。同じ
   *   通常の回なら、照会が返した本文をそのまま `replace` にして送る（サーバは今の回と全体を比べる）。
   */
  function takeover() {
    const shown = round;
    if (shown === undefined) return;
    const pending = pendingTakeover;
    void run(async () => {
      status = "この回を中止して、このキットで復旧を始めています。";
      takeoverRefused = false;
      refused = false;
      cancelling = true;
      try {
        if (pending !== undefined) {
          if (sameRepairRound(pending.replace, shown)) await sendTakeover(pending);
          else pendingTakeover = undefined;
          return;
        }
        let found: RepairFound;
        try {
          found = await kit.discover();
        } catch {
          // 今も占有中の通常の回かを確かめられなかった。交代は送っていない（理由は推測で示さない）。
          takeoverRefused = true;
          return;
        }
        if (!sameRepairRound(found.round, shown) || found.held || !found.outside || found.mine) {
          showOther(found);
          return;
        }
        await sendTakeover({ replace: found.round, repairId: opId(), operation: opId() });
      } finally {
        cancelling = false;
        status = "";
      }
    });
  }

  /**
   * 交代を送り、応答で画面を進める。新しい回の応答なら対象の確認と同意へ。サーバの明示の拒否（誤りの本文つきの 4xx）と
   * 読める応答で交代しなかった場合は拒否の文。応答を確かめられない失敗は結果不明として、同じ要求の再送を待つ。
   */
  async function sendTakeover(request: RepairTakeover) {
    try {
      await kit.takeover(request);
    } catch (cause) {
      if (takeoverOutcomeUnknown(cause)) {
        if (pendingTakeover !== request) {
          takeoverRechecked = false;
          ownRoundSeen = false;
        }
        pendingTakeover = request;
        return;
      }
      pendingTakeover = undefined;
      takeoverRefused = true;
      if (ownRoundSeen) {
        // 最後に照会で確かめたのは、このキットの別の回。前の回の表示と操作（中止）に戻さず、今の回を照会し直して
        // 持ち主に合う画面に進むか、確かめ直しだけの段階に留める（交代の確定は言わない）。
        tookOver = undefined;
        await confirmTakeover();
      }
      return;
    }
    pendingTakeover = undefined;
    tookOver = request.repairId;
    await confirmTakeover();
  }

  /**
   * 交代の確定を受け取った後（または、このキットの別の回を確かめた後に同じ交代の再送が拒否された後。そのときは
   * 確定の文を出さない）、今の回を新しい照会で確かめて示す。応答（保存済みのこともある）からは今の占有や保留を
   * 言わない。前の回の表示と操作はここで閉じ、照会か一覧の読取りに失敗したら、この段階のまま確かめ直しだけを出す
   * （中止も同意も出さない）。終了に進むのは、照会にサーバが読める `available` で答えた（回が無い）ときだけ。
   * HTTP 409（規則の更新・head の不一致など）、照会に合わない応答、通信の失敗は、回が続いているかを言えないので、
   * 確かめ直せるこの段階に留める（理由は推測で示さない。L73）。
   */
  async function confirmTakeover() {
    phase = "takenOver";
    round = undefined;
    ownRoundSeen = false;
    let begun: RepairBegin;
    try {
      begun = await kit.current();
    } catch (cause) {
      if (cause instanceof RepairRoundAbsent) {
        phase = "ended";
        return;
      }
      if (cause instanceof ApiFailure) return;
      throw cause;
    }
    showBegun(begun, begun.kind === "own" ? await kit.list() : undefined);
  }

  /**
   * 結果が分からない交代の後に、送らずに今の回を照会する（読み取りだけ）。照会した回が交代の新しい回（このキットの回）
   * なら交代は確定していた。置き換える回（同じ ID と世代）がなお占有しているなら、交代はその回を閉じていない
   * （確定すれば同じ取引で閉じる）ので控えを捨て、その回を示す（保留なら保留の表示と保留中の中止）。別の回なら
   * その回を示す。照会に失敗したら何も変えない（結果不明のまま）。
   */
  function recheckTakeover() {
    const pending = pendingTakeover;
    if (pending === undefined) return;
    void run(async () => {
      status = "今の回を確かめています。";
      cancelling = true;
      try {
        let found: RepairFound;
        try {
          found = await kit.discover();
        } catch {
          return;
        }
        if (pendingTakeover !== pending) return;
        if (found.mine && found.round.repair_id === pending.repairId) {
          pendingTakeover = undefined;
          tookOver = pending.repairId;
          await confirmTakeover();
          return;
        }
        if (found.mine && !sameRepairRound(found.round, pending.replace)) {
          // このキットの別の回（別のタブで始めたなど）。元の交代の結果とは別に扱い、控えを残す。
          ownRoundSeen = true;
          return;
        }
        if (sameRepairRound(found.round, pending.replace)) pendingTakeover = undefined;
        showOther(found);
      } finally {
        cancelling = false;
        status = "";
      }
    });
  }

  /** 中止の応答を受け取った（L129 の行）。新しい回の資格を照合できた場合だけ、再開の案内を出す。 */
  async function cancelled(eligible: boolean) {
    restartable = await kit.canRestart(eligible);
    phase = "cancelled";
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
        if (cause instanceof RepairActivationConflict) {
          // 同じ回では N の保存を確定できず、回は中止した（docs/i6-log-repair.md「N の活性化中の期限」）。
          // 新しい世代の回から始め直す。このキットは begin の範囲の照合で T の外と確かめている。
          notRetired = !cause.retired;
          await cancelled(true);
          return;
        }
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
    {#if recheckUnconfirmed}
      <p class="warning" role="status">{REPAIR_ROUND_UNCONFIRMED}</p>
    {:else if pendingTakeover && ownRoundSeen}
      <p class="warning" role="status">{REPAIR_TAKEOVER_OWN_ROUND}</p>
    {:else if ownShown}
      <p class="warning" role="status">{REPAIR_OWN_ROUND}</p>
    {:else if held}
      <p class="warning" role="status">{repairInProgress(targetCount)}</p>
    {:else}
      <p class="warning" role="status">{repairOccupied(targetCount)}</p>
      <p>残り {minutes(remaining)}</p>
    {/if}
    {#if overdue}
      <p class="error" role="alert">{REPAIR_OVERDUE}</p>
    {/if}
    <p class="actions">
      {#if recheckUnconfirmed}
        <button type="button" disabled={busy} onclick={recheckAgain}>今の回を確かめる</button>
      {:else if pendingTakeover === undefined && !ownShown}
        <button type="button" disabled={busy} onclick={cancel}>この復旧を中止する</button>
      {/if}
      {#if ownShown && pendingTakeover === undefined && !recheckUnconfirmed}
        <button
          type="button"
          disabled={busy}
          onclick={() => {
            tookOver = undefined;
            void run(confirmTakeover);
          }}
        >
          このキットの回の対象の確認に進む
        </button>
      {/if}
      {#if takeoverOffered}
        <button type="button" class="secondary" disabled={busy} onclick={takeover}>
          この回を中止して、このキットで復旧を始める
        </button>
      {/if}
      {#if pendingTakeover !== undefined}
        <button type="button" class="secondary" disabled={busy} onclick={recheckTakeover}>
          送らずに今の回を確かめる
        </button>
      {/if}
    </p>
  {:else if phase === "takenOver"}
    {#if tookOver !== undefined}
      <p role="status">{REPAIR_TAKEN_OVER}</p>
    {/if}
    <p class="warning" role="status">{REPAIR_TAKEN_OVER_UNCONFIRMED}</p>
    <p>
      <button type="button" disabled={busy} onclick={() => void run(confirmTakeover)}>
        このキットの回を確かめる
      </button>
    </p>
  {:else if phase === "own" && round}
    {#if tookOver === round.repair_id}
      <p role="status">{REPAIR_TAKEN_OVER}</p>
    {/if}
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
  {:else if phase === "stopped"}
    <p class="warning" role="status">{REPAIR_STOPPED}</p>
  {:else if phase === "cancelled"}
    <p role="status">{REPAIR_CANCELLED}</p>
    {#if notRetired}
      <p class="warning" role="status">{REPAIR_BROWSER_NOT_RETIRED}</p>
    {/if}
    {#if restartable}
      <p>{REPAIR_CANCELLED_RESTART}</p>
      <p>
        <button type="button" disabled={busy} onclick={() => begin()}>
          このキットで復旧を始める
        </button>
      </p>
    {/if}
  {:else if phase === "unusable"}
    <p class="error" role="alert">{REPAIR_UNUSABLE}</p>
    {#if kitIsTarget}<p>{REPAIR_KIT_TARGET}</p>{/if}
    <p>
      別の有効なキットを使うか、アプリを更新してからもう一度お試しください。解決しない場合はサポートに連絡してください。
    </p>
  {/if}
  {#if refused && (phase === "other" || phase === "own" || phase === "revoked")}
    <p class="error" role="alert">{REPAIR_CANCEL_REFUSED}</p>
  {/if}
  {#if pendingCancel && (phase === "other" || phase === "own" || phase === "revoked")}
    <p class="warning" role="status">{REPAIR_CANCEL_UNKNOWN}</p>
  {/if}
  {#if takeoverRefused && (phase === "other" || phase === "takenOver")}
    <p class="error" role="alert">{REPAIR_TAKEOVER_REFUSED}</p>
  {/if}
  {#if pendingTakeover && phase === "other"}
    <p class="warning" role="status">{REPAIR_TAKEOVER_UNKNOWN}</p>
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

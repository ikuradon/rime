<script lang="ts">
  /* oxlint-disable eslint/max-lines -- Device enrollment and cancellation share the page lifetime. */
  // oxlint-disable import/max-dependencies -- Route lifecycle, device operations, sheets and scanner wiring.
  import { onDestroy, onMount, untrack } from "svelte";
  import { afterNavigate } from "$app/navigation";
  import { resolve } from "$app/paths";
  import type { DeviceKind, DeviceInfo, TransferInfo } from "@rime/api-types";
  import QrScanner from "../../lib/ui/components/QrScanner.svelte";
  import type { addDevice } from "../../lib/ui/device-flow.ts";
  import {
    D1SasAttempt,
    runD1Sas,
    SAS_TEXT,
    type AttemptEnv,
  } from "../../lib/ui/d1-sas-attempt.svelte.ts";
  import D1SasPanel from "../../lib/ui/components/D1SasPanel.svelte";
  import SasCodeEntry from "../../lib/ui/components/SasCodeEntry.svelte";
  import RecoveryKitSheet from "../../lib/ui/components/RecoveryKitSheet.svelte";
  import DeviceRevoked from "../../lib/ui/components/DeviceRevoked.svelte";
  import RecoveryReminder from "../../lib/ui/components/RecoveryReminder.svelte";
  import DeviceDetailSheet from "../../lib/ui/components/DeviceDetailSheet.svelte";
  import DiagnosticsLink from "../../lib/ui/components/DiagnosticsLink.svelte";
  import Sheet from "../../lib/ui/components/Sheet.svelte";
  import { DeviceRevocation } from "../../lib/ui/device-revocation.svelte.ts";
  import Icon from "../../lib/ui/components/Icon.svelte";
  import RepairStatus from "../../lib/ui/components/RepairStatus.svelte";
  import Starting from "../../lib/ui/components/Starting.svelte";
  import { afterStartup } from "../../lib/ui/sheet/availability.ts";
  import {
    createSheetController,
    type Availability,
    type SheetGuard,
  } from "../../lib/ui/sheet/controller.svelte.ts";
  import type { SheetTarget } from "../../lib/ui/sheet/sheet-url.ts";
  import {
    ADD_PREPARING_UNCONFIRMED_NOTICE,
    ADD_PREPARING_WATCHDOG_MS,
    ADD_STARTING_GUARD,
    ADD_WAITING_GUARD,
    DEVICE_PARAM,
    DEVICE_SENDING_GUARD,
    deviceEnv,
    devicePrefix,
    sasGuard,
  } from "../../lib/ui/device-sheets.ts";
  import {
    giveUpQuestion,
    KIT_ACTIVE_NOTICE,
    KIT_ENDED_NOTICE,
    KIT_GIVE_UP_UNCONFIRMED,
    KIT_GIVEN_UP_NOTICE,
    KIT_GIVE_UP_LATE,
    KIT_HALF_NOTE,
    KIT_LOST_NOTE,
    KIT_WAIT_LIMIT_NOTE,
    KIT_OTHER_NOTICE,
    KIT_PREPARING_GUARD,
    KIT_PUBLISHING_GUARD,
    KIT_REGISTERED_NOTICE,
    KIT_ROW_NOTE,
    KIT_TOO_LATE_NOTICE,
    KIT_WAITING_NOTICE,
  } from "../../lib/ui/kit-sheet-texts.ts";
  import { app, type KitJob } from "../../lib/ui/app.svelte.ts";
  import { dropKitNote, saveKitNote } from "../../lib/ui/kit-note.ts";
  import { restoreKit } from "../../lib/ui/kit-restore.ts";
  import { acrossBackground } from "../../lib/ui/kit-wait.ts";
  import {
    countKits,
    KIND_LABELS,
    kitGraceEnded,
    kitGraceMessage,
    kitHalfRegistered,
    kitInProgress,
    kitProgress,
    knownShareLoad,
    MAX_BROWSERS_NOTE,
    MAX_KNOWN_SHARES,
    stateLabel,
  } from "../../lib/ui/devices.ts";
  import { describeError, describeKitFailure, failureCode } from "../../lib/ui/messages.ts";
  import { KIT_STORAGE_LOST } from "../../lib/ui/storage-lost.ts";
  import { READ_STALLED_NOTICE } from "../../lib/ui/storage-stall.ts";
  import { LIST_OLD, LIST_READING, ListReading } from "../../lib/ui/list-reading.svelte.ts";
  import { REGISTRATION_BUSY_TEXT } from "../../lib/ui/registration-busy.ts";
  import { RegistrationBusy } from "../../lib/storage/index.ts";
  import { parseLogBasis, verifyLogBasis } from "../../lib/sync/log-basis.ts";
  import type { Account } from "../../lib/ui/account-flow.ts";
  import { ignore, sleep } from "../../lib/ui/time.ts";
  import { SAFARI_TAB_NOTICE, unsupportedReason } from "../../lib/platform/requirements.ts";

  /**
   * 操作の結果の文の置き場所（docs/ui-sheets.md 4.1: 一か所だけ）。`add` は端末の追加（シートが開いていればシートの
   * 中、閉じていれば一覧の上）、`device` は端末の詳細の失効・失効の取り消し（同じく詳細のシートか一覧の上）、
   * `page` は一覧の上だけの操作（移管の取り消し・公開の再試行）。
   */
  type Channel = "add" | "device" | "page";

  /** 閉じた後の読み直しの時間の上限（今の一覧の更新と同じ。`app.svelte.ts` の `DEVICE_REFRESH_TIMEOUT_MS`）。 */
  const DEVICE_REFRESH_TIMEOUT_MS = 12_000;

  const LIST_UNREAD =
    "端末の一覧を読めませんでした。下の表示は最後に読めたときのもので、今の状態と違うことがあります。";
  /** 追加は済んだ。残りは許可の公開で、終わる前に画面を閉じると、次に Rime を開くまで新しい端末は署名できない。 */
  const HANDING_OVER =
    "新しい端末にアプリの許可を渡しています。終わるまで、この画面を開いたままにしてください。";

  /** Safari のタブ（ホーム画面に追加していない）で開いているか。 */
  const safariTab = unsupportedReason(globalThis) === "install";
  let invite = $state("");
  let logBasis = $state("");
  let name = $state("");
  let kind = $state<DeviceKind>("browser");
  const messages = $state<Record<Channel, { error: string; notice: string }>>({
    add: { error: "", notice: "" },
    device: { error: "", notice: "" },
    page: { error: "", notice: "" },
  });
  // 追加のシートの中だけの文（読み取りの案内と失敗）。シートを閉じたら消す。
  let formError = $state("");
  let formNotice = $state("");
  let busy = $state(false);
  let scanning = $state(false);
  let incoming = $state<TransferInfo[]>([]);
  let outgoing = $state<TransferInfo[]>([]);
  // サーバ時刻（API の時刻）で、猶予の期限を判断する。
  let now = $state(0);
  let kitJob = $state.raw<KitJob>();
  let qrJob = $state.raw<Awaited<ReturnType<typeof addDevice>>>();
  let qrStarting = $state.raw<AbortController>();
  // 復旧キットの登録の準備（「追加する」を押してから公開の待ちに入るまで）。
  let kitPreparing = $state(false);
  /** 登録と公開を待っている試み。やめたら、その試みの待ちだけを止める。 */
  let kitWaiting = $state.raw<{ job: KitJob; stop: AbortController }>();
  const waitingForKit = $derived(kitJob !== undefined && kitWaiting?.job === kitJob);
  /** やめる操作を送っている試み。 */
  let kitClosing = $state.raw<KitJob>();
  /** 取り消しをサーバが確かめた試み。「やめました」と言うのは、この試みだけ。 */
  let kitCancelled: KitJob | undefined;
  /** 追加の文（`KIT_WAITING_NOTICE`・`KIT_ACTIVE_NOTICE`）が指すキットの試み。 */
  let noticeKit = $state.raw<KitJob>();
  // D1 の照合の試行（docs/ui-s5-plan.md 2.1・2.7）。`shown` は追加のシートの照合の欄に出している試行（ガードの元）、
  // `settling` はシートを閉じた後に `run` の終わりを待ち、閉じた後の文を一覧の上に出している試行。BFCache から戻った
  // ときは記録を捨て、返っていない旧 `run` の数（`staleRuns`）だけを残して新しい開始を抑止する。
  let shown = $state.raw<D1SasAttempt>();
  let settling = $state.raw<D1SasAttempt>();
  let staleRuns = $state(0);
  // 照合コードの欄（`SasCodeEntry`）を作り直す番号。閉じる・「照合画面を閉じる」・BFCache で進める（2.7）。
  let entryKey = $state(0);
  /** `run` が返らない試行がある（リースを持っている）間は、新しい開始を抑止する（2.7）。 */
  const sasPending = $derived(
    shown?.running === true || settling?.running === true || staleRuns > 0,
  );
  const sasWaitLine = $derived(
    staleRuns === 0 && settling?.running === true && settling.verifiedSeen
      ? SAS_TEXT.waitAdding
      : SAS_TEXT.waitStopping,
  );
  // ページの寿命は、実際にルートを離れたときに終える（docs/ui-sheets.md 3.2）。取り消せる通知（`beforeNavigate`）
  // では終えない: シートのガードがアプリの中の遷移を取り消しても、照合・QR・復旧キットの処理を止めないため。
  // 実際に離れたとき: 別のルートへ移った（`afterNavigate`）、ルートの部品が外れた（`onDestroy`）、文書を離れた
  // （`pagehide`。BFCache に入るときも）。BFCache から戻ったら（`pageshow` の `persisted`）、前の試行とその入力を
  // 捨て、新しい試行には新しい寿命を渡す（再読み込みと同じく最初の段階から。3.3。レビュー t279 の F2）。
  let pageLifetime = $state.raw(new AbortController());
  afterNavigate(({ to }) => {
    if (to !== null && to.route.id !== "/devices") pageLifetime.abort();
  });
  onDestroy(() => {
    pageLifetime.abort();
    shown?.retire();
    settling?.retire();
  });
  function left(): void {
    pageLifetime.abort();
  }
  function restored(event: PageTransitionEvent): void {
    if (event.persisted) {
      restart();
      revocation.gate.recheck();
      resumeKit();
    }
  }
  onMount(() => {
    addEventListener("pagehide", left);
    addEventListener("pageshow", restored);
    return () => {
      removeEventListener("pagehide", left);
      removeEventListener("pageshow", restored);
    };
  });

  /** BFCache の前の、返っていない旧 `run` が返った（2.7）。 */
  function staleReturned(): void {
    staleRuns -= 1;
  }

  /** BFCache から戻った: 前の寿命の試行と入力・文を捨て、新しい寿命で最初の段階から（F2）。 */
  function restart(): void {
    pageLifetime.abort();
    pageLifetime = new AbortController();
    busy = false;
    qrJob = undefined;
    qrStarting = undefined;
    kitJob = undefined;
    kitPreparing = false;
    kitWaiting = undefined;
    kitClosing = undefined;
    app.kitWait = undefined;
    // 照合の試行の表示の記録とガードの元を捨てる（再読み込みと同じ。13 章の 2）。返っていない旧 `run` は数だけ残す。
    shown?.retire();
    settling?.retire();
    const stale = [shown, settling].filter((attempt) => attempt?.running === true);
    staleRuns += stale.length;
    for (const attempt of stale) void attempt?.ran.finally(staleReturned);
    shown = undefined;
    settling = undefined;
    addedKey = undefined;
    messages.add.error = "";
    messages.add.notice = "";
    addSheetClosed();
  }

  const list = $derived(app.list);
  const reading = new ListReading();
  /** 一覧が古いか、読めていない。表示中の状態を今のものとして出さない（復旧の続きと同じ決まり）。 */
  const stale = $derived(reading.stale);
  const load = $derived(list === undefined ? null : knownShareLoad(list));
  const visible = $derived(
    list?.devices.filter((device) => device.state !== "revoked" || false) ?? [],
  );
  /** 権限ログの公開を、まだ一度も確かめていない。 */
  const unchecked = $derived(app.publishedMembers === undefined);
  const kitCount = $derived(stale ? undefined : countKits(list));
  const kitMaking = $derived(
    kitJob !== undefined || (!stale && visible.some((device) => kitInProgress(device))),
  );
  const revoked = $derived(list?.devices.filter((device) => device.state === "revoked") ?? []);
  const self = $derived(app.account?.key.publicKey);
  // キットの文は、出した時点ではなく今の一覧の状態に合わせる: 有効になったらキットのページでの操作を求めず、有効で
  // なくなったら（失効・失効の猶予）「有効になりました」を残さない。
  const addNotice = $derived.by(() => {
    // 待っている間は、文が消えていても（公開の再試行の後など）作成中であることを言う。
    const notice = messages.add.notice || (waitingForKit ? KIT_WAITING_NOTICE : "");
    if (![KIT_WAITING_NOTICE, KIT_ACTIVE_NOTICE, KIT_TOO_LATE_NOTICE].includes(notice))
      return notice;
    const state = list?.devices.find((device) => device.device_key === noticeKit?.key)?.state;
    if (state === "revocation_pending" || state === "revoked") return "";
    if (notice === KIT_WAITING_NOTICE) {
      // 同じキットが別の試みの組で登録されていたら、この試みのことは何も言わない（待ちはすぐに終わる）。
      const progress = noticeKit === undefined ? "waiting" : kitProgress(list, noticeKit, now);
      if (progress === "other") return "";
      return progress === "member" ? KIT_REGISTERED_NOTICE : notice;
    }
    return notice === KIT_TOO_LATE_NOTICE || state === "active" ? notice : "";
  });
  /** 「このキットをやめる」を出す試み。一覧で有効になった後は出さない（失効は、一覧のキットから）。 */
  const abandonable = $derived.by(() => {
    if (kitJob?.giveUp === undefined) return;
    // 追加の直後は、古い一覧にまだ載っていない（`ended`）。
    return ["waiting", "ended"].includes(kitProgress(list, kitJob, now)) ? kitJob : undefined;
  });
  /** この画面で追加が済んだブラウザの鍵（QR・貼り付け）。 */
  let addedKey = $state<string>();
  /** 追加が済んだブラウザが、まだ権限ログの鍵を受け取っていない（公開の途中か、失敗して次の読み直しを待っている）。 */
  const handingOver = $derived.by(() => {
    const attempt = shown ?? settling;
    const key = attempt?.added === true ? attempt.peer : addedKey;
    return (
      key !== undefined &&
      list?.devices.find((device) => device.device_key === key)?.state !== "revoked" &&
      app.publishedMembers?.has(key) !== true
    );
  });
  const pendingPublication = $derived(
    !stale && visible.some((device) => kitPublicationPending(device)),
  );

  /** 端末の追加の、長い操作の途中で閉じるときの決まり（4.2 の端末の行）。 */
  const addGuard = $derived.by<SheetGuard | null>(() => {
    const sas = sasGuard(shown);
    if (sas !== null) return sas;
    const starting = qrStarting;
    if (starting !== undefined)
      return {
        ...ADD_STARTING_GUARD,
        stop: () => {
          starting.abort();
        },
      };
    if (kitPreparing) return KIT_PREPARING_GUARD;
    if (qrJob !== undefined) return ADD_WAITING_GUARD;
    if (kitJob !== undefined && waitingForKit) return KIT_PUBLISHING_GUARD;
    return null;
  });

  // 端末のページのシート（docs/ui-sheets.md 1 章・3.1）: 復旧キット（見るだけ）、端末の追加（全高）、端末の詳細。
  // 浅い遷移（シートの開閉）は行き先のルートが同じなので、ページの寿命は終わらない。
  const sheets = createSheetController({
    path: "/devices",
    kinds: { kit: {}, add: {}, device: { params: { d: DEVICE_PARAM } } },
    guard: () => {
      const open = sheets.sheet?.kind;
      if (open === "add") return addGuard;
      if (open === "device") return revocation.sending ? DEVICE_SENDING_GUARD : null;
      return null;
    },
    available: availability,
    working: () => addGuard !== null || revocation.sending || scanning || kitClosing !== undefined,
  });

  /** URL から開く対象（3.3）。端末の詳細は、読んだ一覧で先頭 16 桁がちょうど一件に合うときだけ。 */
  function availability(target: SheetTarget): Availability {
    const started = afterStartup(app.phase);
    if (started !== "ok" || target.kind !== "device") return started;
    const devices = app.list?.devices;
    if (devices === undefined) return "pending";
    const prefix = target.params["d"] ?? "";
    return devices.filter((device) => device.device_key.startsWith(prefix)).length === 1
      ? "ok"
      : "missing";
  }

  const selected = $derived.by(() => {
    const open = sheets.sheet;
    if (open?.kind !== "device") return;
    const prefix = open.params["d"] ?? "";
    const matches = list?.devices.filter((device) => device.device_key.startsWith(prefix)) ?? [];
    return matches.length === 1 ? matches[0] : undefined;
  });
  // 開いている間に一覧から外れた（表示中の失効で一覧が消えたなど）ときも、ガード中は閉じない（3.3）。その間は
  // 最後に読めた端末の表示のまま保ち、シートの部品を外さない（ガードが外れたら、制御が閉じる）。
  let lastShown = $state.raw<DeviceInfo>();
  const detail = $derived.by(() => {
    if (selected !== undefined) return selected;
    const open = sheets.sheet;
    const prefix = open?.kind === "device" ? open.params["d"] : undefined;
    return prefix !== undefined && lastShown?.device_key.startsWith(prefix) === true
      ? lastShown
      : undefined;
  });
  // 失効・失効の取り消しの確かめと送信（復旧の続きと共有する）。結果の文はその端末に結び付ける（F4）。
  const revocation = new DeviceRevocation({
    sheets: () => sheets,
    selected: () => selected,
    detail: () => detail,
    life: () => pageLifetime,
    busy: () => busy,
    run: (action) => guarded(action, "device"),
    message: messages.device,
    started: (device) => {
      deviceResult = device.device_key;
    },
  });
  const addOpen = $derived(sheets.sheet?.kind === "add");
  const deviceOpen = $derived(detail !== undefined);

  // 追加のシートを閉じたら、最初の段階に戻す（入力・読み取り・照合の画面）。走っている処理と結果の文は残し、
  // 一覧の上に出す（4.2）。詳細のシートを別の端末で開いたら、前の端末の結果の文を出さない。
  let addShown = false;
  // 詳細の結果の文（`messages.device`）が属する端末（F4）。同じ端末を開き直したら保ち、別の端末を開いたら切り替える。
  let deviceResult = $state<string>();
  $effect(() => {
    const open = addOpen;
    const device = selected?.device_key;
    const current = selected;
    untrack(() => {
      if (current !== undefined) lastShown = current;
      if (addShown && !open) addSheetClosed();
      addShown = open;
      if (device !== undefined && device !== deviceResult) {
        messages.device.error = "";
        messages.device.notice = "";
        deviceResult = undefined;
      }
    });
  });

  function addSheetClosed(): void {
    invite = "";
    name = "";
    kind = "browser";
    scanning = false;
    formError = "";
    formNotice = "";
    entryKey += 1;
    // 閉じた試行は精算に移り、ガードに戻らない（2.7）。
    const attempt = shown;
    if (attempt === undefined) return;
    shown = undefined;
    settling = attempt;
    attempt.markClosed();
  }

  // 閉じた後の読み直し（2.5）: 試行のアカウントの API で副作用なしに読み、表示のための取り直しは応答のアカウントを
  // 照合してから代入する。
  const attemptEnv: AttemptEnv = {
    read: (account) =>
      deviceEnv().devices(account.api.withSignal(AbortSignal.timeout(DEVICE_REFRESH_TIMEOUT_MS))),
    display: async (account, live) => {
      const shownList = await app.refresh(account.accountId, live);
      if (shownList === undefined || !live()) return false;
      void app.refreshMembership().catch(ignore);
      return true;
    },
    current: () => app.account,
  };

  /** 「絵文字で照合する」（照合コードの欄の出口。2.1: 走っている試行も、返っていない試行も無いときだけ）。 */
  function startSas(sid: string): void {
    const account = app.account;
    if (account === undefined || busy || shown !== undefined || sasPending) return;
    if (qrJob !== undefined || qrStarting !== undefined || kitJob !== undefined) return;
    const life = pageLifetime;
    // t487: 押した時点の名前と照合情報を写す。確かめの間も欄は編集でき、その後の値を照合に使わない（追加の `add` と同じ）。
    const form = { name: name.trim(), logBasis };
    // B1（t478）: 照合の開始も、メインのデータベースが書き込みに答えるかを先に確かめる（約 2 秒）。確かめの間は
    // `busy`（入力と開始を止める）。答えなければ何も始めない。
    void guarded(async () => {
      const answers = await deviceEnv().databaseAnswers(account);
      // 確かめの間にシートを閉じた・ページを離れた・別の追加が始まった: 何も始めず、文も出さない。
      if (life !== pageLifetime || !addOpen || shown !== undefined || sasPending) return;
      if (qrJob !== undefined || qrStarting !== undefined || kitJob !== undefined) return;
      if (!answers) {
        messages.add.error = READ_STALLED_NOTICE;
        return;
      }
      beginSas(account, sid, form);
    }, "add");
  }

  function beginSas(account: Account, sid: string, form: { name: string; logBasis: string }): void {
    // 新しい試行を始めたら、前の試行の閉じた後の文は一覧の上から消し、前の試行の読み直しと一覧の更新も捨てる
    // （2.1。直し 1 の F2）。
    retireSettled();
    const attempt = new D1SasAttempt(account, pageLifetime.signal, attemptEnv);
    shown = attempt;
    const deviceName = form.name || "新しい端末";
    void attempt.run((ui, signal, offered) =>
      runD1Sas(
        account,
        sid,
        deviceName,
        {
          offerSas: (...args) => deviceEnv().offerSas(...args),
          before: (wait) => checkLogBasis(account, form.logBasis, wait),
          after: () => app.refreshDevices(),
          pollMs: 3000,
        },
        ui,
        signal,
        offered,
      ),
    );
  }

  /** 閉じた照合の試行の文を一覧の上から消し、その試行を失効させる（直し 1 の F2・F3）。 */
  function retireSettled(): void {
    settling?.retire();
    settling = undefined;
    addedKey = undefined;
  }

  /** 失敗の後の「照合画面を閉じる」: 入力の段階に戻す（`run` が返った後だけ出る。2.7）。 */
  function resetSas(): void {
    const attempt = shown;
    if (attempt?.running !== false) return;
    shown = undefined;
    entryKey += 1;
    // 照合済みで止めた試行は、追加が済んだかを一覧の上で確かめる（閉じたときと同じ精算に移す）。
    if (attempt.verifiedSeen && !attempt.added) {
      settling = attempt;
      attempt.markClosed();
    }
  }

  function kitPublicationPending(device: DeviceInfo): boolean {
    return (
      device.kind === "recovery_kit" &&
      (device.state === "active" ||
        (device.state === "revocation_pending" && !kitGraceEnded(device, now))) &&
      app.publishedMembers?.has(device.device_key) !== true
    );
  }

  async function load2(): Promise<void> {
    const account = app.account;
    if (account === undefined) return;
    const refreshing = reading
      .reload()
      .then(() => app.refreshMembership())
      .catch(ignore);
    try {
      const all = await deviceEnv().transfers(account.api);
      outgoing = all.outgoing.filter((t) => t.state === "pending");
      incoming = all.incoming;
    } catch {
      outgoing = [];
    }
    await refreshing;
  }

  $effect(() => {
    if (app.phase === "ready")
      untrack(() => {
        void load2();
        resumeKit();
      });
  });

  // 猶予の期限に達したキットがあれば、古い一覧のままにせず取り直す。
  let refreshedAt = 0;
  $effect(() => {
    const ended = app.list?.devices.some((device) => kitGraceEnded(device, now)) === true;
    if (ended && refreshedAt !== now) {
      refreshedAt = now;
      void untrack(() => app.refreshDevices().catch(ignore));
    }
  });

  onMount(() => {
    now = app.account?.api.now() ?? now;
    const timer = setInterval(() => {
      now = app.account?.api.now() ?? now;
    }, 5000);
    return () => {
      clearInterval(timer);
    };
  });

  function failureText(cause: unknown): string {
    // 登録のロックを持つのが、この画面の前の追加か別のタブかは分からない: どちらでも言える事実だけを書く。
    if (cause instanceof RegistrationBusy) return REGISTRATION_BUSY_TEXT;
    return failureCode(cause) === "conflict" && load?.full === true
      ? `既知の検証点が上限（${MAX_KNOWN_SHARES}）に達しているため、端末を追加できません。`
      : describeError(cause);
  }

  // 追加（QR・貼り付け・復旧キット）の通し番号。準備を引き継いだ（`adopt`）追加ごとに進める。約 1 分で見切った前の追加の
  // 遅い結果は、その後に別の追加が準備を引き継いでいない（番号が同じ）間で、ほかに追加も照合も動いていないときだけ
  // 画面に触る（t483 の P2-1）。登録のロックで止まっただけの追加（`RegistrationBusy`）や確かめで止まった追加は、準備を
  // 引き継いでいないので番号を進めず、前の追加の遅い結果をその後も引き継げる（t483 の P2-3）。
  let addToken = 0;
  /** 追加・照合のどれかが、画面の状態を持っている（遅い結果が文を上書きしてはならない）。 */
  function addLive(): boolean {
    return (
      qrJob !== undefined ||
      kitJob !== undefined ||
      qrStarting !== undefined ||
      kitPreparing ||
      shown !== undefined ||
      sasPending
    );
  }

  async function guarded(action: () => Promise<void>, channel: Channel = "page"): Promise<void> {
    if (busy) return;
    // BFCache から戻った後は、前の寿命の操作の結果を書かない（F2）。
    const life = pageLifetime;
    busy = true;
    const target = messages[channel];
    target.error = "";
    target.notice = "";
    if (channel === "add") {
      formError = "";
      formNotice = "";
    }
    try {
      await action();
    } catch (cause) {
      if (life !== pageLifetime) return;
      target.error = failureText(cause);
    } finally {
      if (life === pageLifetime) busy = false;
    }
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- The page owns the offer from submission through cancellation.
  function add(): Promise<void> {
    // oxlint-disable-next-line eslint/max-lines-per-function, eslint/complexity -- Keep the start signal and the matching UI state together.
    return guarded(async () => {
      const account = app.account;
      if (account === undefined) return;
      // 照合の欄を出している間と、返っていない照合の試行がある間は始めない（2.7。ボタンの無効だけに頼らない）。
      if (qrJob !== undefined || shown !== undefined || sasPending) return;
      if (kitJob !== undefined) {
        messages.add.error =
          "作成中のキットがあります。キットのページで保存と確認を続けるか、「このキットをやめる」を押してください。";
        return;
      }
      // 次の追加（QR・貼り付け・復旧キット）を受け付けた: 前の SAS の結果の文を消す（一か所だけ。直し 1 の F3）。
      retireSettled();
      // t487: 押した時点の入力を一度だけ写す。確かめ（約 2 秒）の間も欄は編集でき、シートを閉じれば欄は空になる。
      // 鍵・照合・呼び出し・精算は、すべてこの写しだけから決める（生の欄をその後に読まない）。
      const submitted = {
        invite: invite.trim(),
        name: name.trim(),
        kind,
        logBasis,
      };
      const kitKey =
        submitted.kind === "recovery_kit"
          ? deviceEnv().pairingInvite(submitted.invite, account.api.origin).device_key
          : null;
      const life = pageLifetime;
      // B1（t478）: メインのデータベースが書き込みに答えないとき、登録の確保（書き込み）は永久に返らない。何も始めずに
      // 文を出す。判断の画面と同じ確かめ（約 2 秒）。
      const answers = await deviceEnv().databaseAnswers(account);
      if (life !== pageLifetime) return;
      // 確かめの間に、前の追加の遅い結果が引き継がれた・照合が始まった: その文を上書きせず、何も始めない（`startSas` と同じ）。
      if (addLive()) return;
      if (!answers) {
        messages.add.error = READ_STALLED_NOTICE;
        return;
      }
      const token = addToken;
      const starting = kitKey === null ? new AbortController() : undefined;
      qrStarting = starting;
      kitPreparing = kitKey !== null;
      if (starting) messages.add.notice = "追加の準備中です。";
      const signal = starting ? AbortSignal.any([life.signal, starting.signal]) : life.signal;
      // 準備の全体（ログの照合と `addDevice`）。画面が待つのをやめても続け、遅れて終われば `adopt` が引き継ぐ。
      const preparing = (async () => {
        await checkLogBasis(account, submitted.logBasis, signal);
        return deviceEnv().addDevice(
          account,
          submitted.invite,
          submitted.name || (kitKey === null ? "新しい端末" : "復旧キット"),
          submitted.kind,
          signal,
        );
      })();
      const expired = Promise.withResolvers<"expired">();
      const watchdog = setTimeout(() => {
        expired.resolve("expired");
      }, ADD_PREPARING_WATCHDOG_MS);
      let job: Awaited<ReturnType<typeof addDevice>> | "expired";
      try {
        job = await Promise.race([preparing, expired.promise]);
      } catch (cause) {
        if (life !== pageLifetime) return;
        messages.add.notice = "";
        if (starting?.signal.aborted === true) {
          stopped();
          return;
        }
        throw cause;
      } finally {
        clearTimeout(watchdog);
        if (life === pageLifetime) {
          qrStarting = undefined;
          kitPreparing = false;
        }
      }
      if (life !== pageLifetime) return;
      if (job === "expired") {
        // 約 1 分たっても返らない: シートと操作を空ける。登録が始まったかは分からない（確認できていない）と言い、
        // 処理は止めない。遅れて返れば、今の文に置き換えて続ける（`adopt`）。
        messages.add.notice = "";
        messages.add.error = ADD_PREPARING_UNCONFIRMED_NOTICE;
        void (async () => {
          try {
            const late = await preparing;
            // この画面の寿命が続き、今の追加が自分で、ほかに動いているものが無いときだけ、今の流れに進む。そうで
            // なければ画面に触らず、預かった追加を終える（登録のロックを放す。サーバに出した分はそのまま一覧に出る）。
            if (life === pageLifetime && token === addToken && !addLive())
              adopt(late, kitKey, submitted);
            else void late.finish().catch(ignore);
          } catch (cause) {
            if (life !== pageLifetime || token !== addToken || addLive()) return;
            messages.add.notice = "";
            if (starting?.signal.aborted === true) stopped();
            else messages.add.error = failureText(cause);
          }
        })();
        return;
      }
      adopt(job, kitKey, submitted);
    }, "add");
  }

  /** 中止した準備が終わった（遅れて終わった場合も）。 */
  function stopped(): void {
    invite = "";
    messages.add.error = "";
    messages.add.notice =
      "追加の待機を終了しました。やり直すときは新しい端末で招待コードを作ってください。";
  }

  /** 準備が終わった: 入力を空にし、QR は完了待ちへ、キットは公開の待ちへ移る。前の文（待ちが長引いた文）は置き換える。 */
  function adopt(
    job: Awaited<ReturnType<typeof addDevice>>,
    kitKey: string | null,
    submitted: { invite: string; name: string },
  ): void {
    addToken += 1;
    // 待つ間に入れ直した入力は消さない。
    if (invite.trim() === submitted.invite) invite = "";
    if (name.trim() === submitted.name) name = "";
    messages.add.error = "";
    if (kitKey === null) {
      qrJob = job;
      messages.add.notice = job.retryingSigner
        ? "残りの追加の準備ができました。新しい端末の画面で完了を待っています。"
        : "追加の準備ができました。新しい端末の画面で完了を待っています。";
      const origin = app.account?.api.origin;
      const key =
        origin === undefined
          ? undefined
          : deviceEnv().pairingInvite(submitted.invite, origin).device_key;
      void settle(job, key);
    } else {
      const { giveUp, pairs, enrollments } = job;
      const { account } = app;
      if (account !== undefined && pairs !== undefined && enrollments !== undefined)
        saveKitNote({
          account: account.accountId,
          device: account.key.publicKey,
          key: kitKey,
          pairs,
          enrollments,
        });
      waitForKit({
        account: account?.accountId,
        key: kitKey,
        pairs,
        finish: job.finish,
        ...(giveUp !== undefined && { giveUp }),
      });
    }
  }

  function waitForKit(job: KitJob): void {
    kitJob = job;
    app.kitWait = job;
    noticeKit = job;
    messages.add.notice = KIT_WAITING_NOTICE;
    void settleKit(job);
  }

  /**
   * 前にこのページを離れたとき、または読み直す前の、作成中のキットの待ちを続ける。別のアカウントで始めたものは捨てる。
   */
  function resumeKit(): void {
    const job = app.kitWait;
    if (addLive()) return;
    if (job === undefined) void resumeNoted();
    else if (job.account === app.account?.accountId) waitForKit(job);
    else {
      app.kitWait = undefined;
      dropKitNote();
    }
  }

  async function resumeNoted(): Promise<void> {
    const { account } = app;
    const life = pageLifetime;
    if (account === undefined) return;
    const job = await restoreKit(account);
    if (job === undefined || app.account !== account || addLive()) return;
    if (life === pageLifetime && !life.signal.aborted) waitForKit(job);
  }

  function startScan(): void {
    if (busy || scanning) return;
    formError = "";
    scanning = true;
  }

  async function checkLogBasis(
    { rt, api, key, accountId, identity }: Account,
    rawBasis: string,
    signal: AbortSignal,
  ) {
    const basis = parseLogBasis(rawBasis);
    if (basis !== undefined)
      await verifyLogBasis(
        {
          wasm: rt.wasm,
          api: api.withSignal(signal),
          key,
          accountId,
          anchor: identity.anchor,
          signerKey: identity.signer.groupKey,
        },
        basis,
      );
  }

  // 検査だけ。承認（「追加する」）まで登録を始めず、読んだ文字列を記録も外部送信もしない。
  function scanned(text: string): void {
    if (!scanning) return;
    scanning = false;
    const origin = app.account?.api.origin;
    try {
      if (origin === undefined) throw new Error();
      deviceEnv().pairingInvite(text, origin);
    } catch {
      formError = "端末を追加する QR コードではありません。招待コードを貼り付けてください。";
      return;
    }
    invite = text;
    formNotice = "招待コードを読み取りました。内容を確かめて「追加する」を押してください。";
  }

  async function settleKit(job: KitJob): Promise<void> {
    const life = pageLifetime;
    if (waitingForKit || life.signal.aborted) return;
    const wait = { job, stop: new AbortController() };
    const signal = AbortSignal.any([life.signal, wait.stop.signal]);
    kitWaiting = wait;
    messages.add.error = "";
    try {
      const result = await acrossBackground(() => app.settleKit(job, signal), signal);
      if (result === "closed" || signal.aborted) return;
      const givenUp = kitCancelled === job;
      forgetKit(job);
      if (result === "published") {
        // やめる操作に間に合わなかったことを伝えた文は、残す。
        if (messages.add.notice !== KIT_TOO_LATE_NOTICE) messages.add.notice = KIT_ACTIVE_NOTICE;
        // 「やめられたか確かめられない」の文は、待ちが済んだ今は古い（t542）。
        messages.add.error = "";
      } else if (result === "ended" && givenUp) {
        messages.add.notice = KIT_GIVEN_UP_NOTICE;
      } else if (result === "other") {
        messages.add.notice = KIT_OTHER_NOTICE;
        messages.add.error = "";
      } else {
        messages.add.notice = "";
        messages.add.error =
          result === "ended"
            ? KIT_ENDED_NOTICE
            : "キットの登録を確認できませんでした。キットのページからやり直してください。";
      }
    } catch (cause) {
      if (signal.aborted) return;
      messages.add.notice = "";
      messages.add.error = describeKitFailure(cause);
    } finally {
      if (kitWaiting === wait) kitWaiting = undefined;
    }
  }

  function broughtIntoView(node: HTMLElement, _text: string): { update: () => void } {
    const update = (): void => {
      node.scrollIntoView({ block: "nearest" });
    };
    update();
    return { update };
  }

  /** 離れて戻っても、読み直しても、この試みを続けない。 */
  function releaseWait(job: KitJob): void {
    if (app.kitWait !== job) return;
    app.kitWait = undefined;
    dropKitNote();
  }

  function forgetKit(job: KitJob): void {
    releaseWait(job);
    if (kitJob === job) kitJob = undefined;
  }

  /** 確かめの窓を出している間に有効になった・終わったキットには実行しない（`stage` が変わる）。 */
  function askGiveUp(job: KitJob): void {
    const question = giveUpQuestion(job.key);
    sheets.ask(
      question,
      () => (abandonable === job && kitClosing === undefined ? question.stage : null),
      () => void giveUpKit(job),
    );
  }

  /** 表示中の試みだけを終える。先に有効になっていたら何も取り消さず、そのことを言う。 */
  async function giveUpKit(job: KitJob): Promise<void> {
    if (job.giveUp === undefined || kitClosing !== undefined) return;
    const life = pageLifetime;
    kitClosing = job;
    messages.add.error = "";
    try {
      // 片付けの間に別の画面へ移って戻っても、やめたキットの待ちを続けない（t542）。
      const result = await job.giveUp((outcome) => {
        if (outcome === "given-up") kitCancelled = job;
        releaseWait(job);
      });
      if (life !== pageLifetime) return;
      if (kitJob !== job && (result !== "active" || addLive())) {
        // 登録の待ちが先に終わりを知って、文も出し終えた（または、次の追加を始めた）。取り消しは、今確かめた。
        if (result === "given-up" && messages.add.error === KIT_ENDED_NOTICE) {
          messages.add.error = "";
          messages.add.notice = KIT_GIVEN_UP_NOTICE;
        }
        return;
      }
      if (result === "active") {
        messages.add.notice = KIT_TOO_LATE_NOTICE;
        return;
      }
      if (kitWaiting?.job === job) kitWaiting.stop.abort();
      forgetKit(job);
      messages.add.notice = result === "given-up" ? KIT_GIVEN_UP_NOTICE : "";
      if (result === "ended") messages.add.error = KIT_ENDED_NOTICE;
      void app.refresh();
    } catch {
      if (life !== pageLifetime) return;
      messages.add.error =
        kitJob === job ? KIT_GIVE_UP_UNCONFIRMED : messages.add.error + KIT_GIVE_UP_LATE;
    } finally {
      if (kitClosing === job) kitClosing = undefined;
    }
  }

  /** 相手が終えて一覧に現れたら後片付けする。 */
  async function settle(job: NonNullable<typeof qrJob>, key: string | undefined): Promise<void> {
    const life = pageLifetime;
    /* oxlint-disable eslint/no-await-in-loop */
    try {
      while (!life.signal.aborted) {
        await sleep(3000);
        if (qrJob !== job || life.signal.aborted) return;
        if ((await job.completed()) && qrJob === job) {
          await job.finish().catch(ignore);
          // 追加はもう済んだ。許可の公開（通信が遅いと 1 分近くかかる）は待たずに言う。
          void app.refreshDevices().catch(ignore);
          if (qrJob === job) {
            messages.add.notice = "端末が追加されました。";
            addedKey = key;
          }
          return;
        }
      }
    } catch (cause) {
      if (qrJob !== job || life.signal.aborted) return;
      messages.add.notice = "";
      messages.add.error =
        cause instanceof DOMException && cause.name === "AbortError"
          ? "追加の待ちが途中で終わりました。一覧に新しい端末が無ければ、新しい招待コードでやり直してください。"
          : describeError(cause);
    } finally {
      await job.finish().catch(ignore);
      if (qrJob === job) qrJob = undefined;
    }
    /* oxlint-enable eslint/no-await-in-loop */
  }

  function stopAdding(): void {
    if (qrStarting !== undefined) {
      // 準備中の中止は、シートの「中止」と同じ確かめの窓を通す（2.3）。
      sheets.requestClose("stop");
      return;
    }
    void guarded(async () => {
      const job = qrJob;
      if (job === undefined) return;
      qrJob = undefined;
      await job.finish();
      messages.add.notice =
        "追加の待機を終了しました。やり直すときは新しい端末で招待コードを作ってください。";
    }, "add");
  }

  function cancelOutgoing(id: string): Promise<void> {
    return guarded(async () => {
      const account = app.account;
      if (account === undefined) return;
      await deviceEnv().cancelTransfer(account.api, id);
      messages.page.notice = "移管を取り消しました。";
      await load2();
    });
  }

  function when(seconds: number): string {
    return new Date(seconds * 1000).toLocaleString("ja-JP");
  }
</script>

<svelte:head>
  <title>端末 | Rime</title>
</svelte:head>

<main>
  <h1>端末</h1>
  <p class="lead">あなたの署名を受け持つ端末です。{MAX_BROWSERS_NOTE}</p>
  {#if sheets.pageNotice !== null}
    <p class="notice" role="status">{sheets.pageNotice}</p>
  {/if}

  {#if app.phase === "loading"}
    <!-- 起動を待つ間は、登録済みでないとは言わない（3.3。レビュー t279 の F5）。 -->
    <Starting />
  {:else if app.phase === "revoked"}
    <DeviceRevoked />
  {:else if app.phase === "failed"}
    <!-- サーバーに届かないまま開いた: 登録済みでないとは言わない。 -->
    <p class="error" role="alert">端末の一覧を読めませんでした。{app.failure}</p>
    <DiagnosticsLink />
    <div class="actions">
      <button type="button" onclick={() => location.reload()}>もう一度読む</button>
    </div>
  {:else if app.phase !== "ready"}
    <p class="notice">登録済みの端末でだけ使えます。</p>
  {:else}
    {#if safariTab}
      <!-- t460: キットで復旧した Safari のタブ（N）。署名と通知は使えないことと、次の手順だけを書く（L73）。 -->
      <div class="notice" role="note">
        <p>{SAFARI_TAB_NOTICE}</p>
        <p><a href={resolve("/recover")}>復旧の続きを開く</a></p>
      </div>
    {/if}
    <RecoveryReminder />
    <p class="lead">
      複数の画面でこの操作を一回ずつ進めるには、この版以降の画面だけを開いてください。以前の画面が開いている場合は閉じて、開き直してください。
    </p>
    {#if app.list?.repair_target_count !== undefined}
      <RepairStatus
        count={app.list.repair_target_count}
        mode="list"
        unreadable={app.permissionDiagnostic !== undefined}
      />
    {/if}
    {#if messages.page.error}<p class="error" role="alert">{messages.page.error}</p>{/if}
    {#if messages.page.notice}<p class="success" role="status">{messages.page.notice}</p>{/if}
    {#if !deviceOpen}
      {#if messages.device.error}<p class="error" role="alert">{messages.device.error}</p>{/if}
      {#if messages.device.notice}
        <p class="success" role="status">{messages.device.notice}</p>
      {/if}
    {/if}
    {#if !addOpen}
      <!-- 追加のシートを閉じたあと: 操作の様子と続ける手段を一か所だけ（4.2）。 -->
      {#if messages.add.error}<p class="error" role="alert">{messages.add.error}</p>{/if}
      {#if messages.add.error === KIT_STORAGE_LOST}<button
          type="button"
          onclick={() => location.reload()}
        >
          再読み込み
        </button>{/if}
      {#if addNotice}<p class="success" role="status">{addNotice}</p>{/if}
      {#if handingOver}<p role="status">{HANDING_OVER}</p>{/if}
      {#if settling?.listLine}
        <!-- 閉じた照合の試行の文（4.3 の契約 3・4。確かめてから。一か所だけ）。 -->
        {@const attempt = settling}
        {@const line = settling.listLine}
        <p class={line.tone} role={line.tone === "error" ? "alert" : "status"}>{line.text}</p>
        {#if line.retry}
          <div class="actions">
            <button
              type="button"
              class="secondary"
              disabled={attempt.recheck === "checking"}
              onclick={() => {
                if (settling === attempt) void attempt.check();
              }}
            >
              もう一度確かめる
            </button>
          </div>
        {/if}
      {/if}
      {#if qrJob || kitJob}
        <div class="actions">
          {#if qrJob}
            <button type="button" class="secondary" onclick={stopAdding}>追加をやめる</button>
            <button type="button" onclick={() => void sheets.open("add")}>開く</button>
          {:else if kitJob}
            {@const job = kitJob}
            {#if !waitingForKit}
              <button type="button" onclick={() => settleKit(job)}>
                キットの権限ログの公開を再試行
              </button>
            {/if}
            <!-- 続きと、やめる手段はシートの中（確かめの窓は、シートの上に出す）。 -->
            <button type="button" class="secondary" onclick={() => void sheets.open("add")}>
              作成中のキットを開く
            </button>
          {/if}
        </div>
      {/if}
    {/if}

    {#each outgoing as transfer (transfer.transfer_id)}
      <section class="warning" role="alert">
        <p>
          <strong>別の端末が、このアカウントの鍵（nsec）の移管を求めています。</strong>
          {when(transfer.effective_at)} に効きます。心当たりがなければ、取り消してください。
        </p>
        <div class="actions">
          <button
            type="button"
            class="danger"
            disabled={busy}
            onclick={() => cancelOutgoing(transfer.transfer_id)}
          >
            移管を取り消す
          </button>
        </div>
      </section>
    {/each}

    {#if load?.full === true}
      <p class="error" role="alert">
        既知の検証点が上限（{MAX_KNOWN_SHARES}）に達しています。端末を追加できません。古い端末を整理しても減らないので、運用者に相談してください。
      </p>
    {:else if load?.near === true}
      <p class="warning" role="alert">
        既知の検証点が {load.count} 件で、上限（{MAX_KNOWN_SHARES}）に近づいています。
      </p>
    {/if}

    <h2 class="section">一覧</h2>
    {#if stale && (reading.unread || reading.readAt !== undefined)}
      <p class="warning" role="alert">{reading.unread ? LIST_UNREAD : LIST_OLD}</p>
      <div class="actions">
        <button
          type="button"
          class="secondary"
          disabled={reading.refreshing}
          onclick={() => void load2()}
        >
          もう一度読む
        </button>
      </div>
    {/if}
    <ul class="list devices">
      {#each visible as device (device.device_key)}
        {@const grace = kitGraceMessage(device, now, true, stale)}
        {@const pending = kitPublicationPending(device)}
        <li class="linked">
          <button
            type="button"
            class="rowlink"
            onclick={() => void sheets.open("device", { d: devicePrefix(device) })}
          >
            <span class="ic">
              <Icon name={device.kind === "recovery_kit" ? "key" : "phone"} />
            </span>
            <span class="tx">
              <b>
                {device.name}
                {#if device.device_key === self}<span class="badge ok">この端末</span>{/if}
              </b>
              <span>
                {KIND_LABELS[device.kind]}・{stateLabel(device, {
                  pending,
                  stale,
                  unchecked,
                })}・追加 {when(device.created_at)}
                {#if device.kit_generation !== undefined}
                  ・世代 {device.kit_generation}{!pending &&
                  !stale &&
                  device.kit_generation === list?.current_kit_generation
                    ? "（最新）"
                    : ""}
                {/if}
              </span>
            </span>
            <span class="go"><Icon name="chev" /></span>
          </button>
          {#if grace !== undefined}
            <p class="warning row-note" role={stale ? undefined : "alert"}>{grace}</p>
          {:else if !stale && kitGraceEnded(device, now)}
            <p class="warning row-note" role="status">
              失効の期限に達しました。もう取り消せません。一覧を更新しています。
            </p>
          {:else if !stale && kitInProgress(device) && device.device_key !== kitJob?.key}
            <p class="muted row-note">{KIT_ROW_NOTE}</p>
          {:else if !stale && kitHalfRegistered(device) && device.device_key !== kitJob?.key}
            <p class="muted row-note">{KIT_HALF_NOTE}</p>
          {/if}
        </li>
      {/each}
    </ul>
    <!-- 一覧の下に置く: 読み終えて消えたときに、押そうとしている行を動かさない。 -->
    {#if stale && reading.refreshing}<p role="status">{LIST_READING}</p>{/if}
    {#if revoked.length > 0}
      <details class="revoked">
        <summary class="muted">失効済み（{revoked.length}）</summary>
        <ul class="plain">
          {#each revoked as device (device.device_key)}
            <li class="muted">{device.name}（{KIND_LABELS[device.kind]}）</li>
          {/each}
        </ul>
      </details>
    {/if}
    {#if pendingPublication && !waitingForKit && kitJob === undefined}
      <div class="actions">
        <button type="button" disabled={busy} onclick={() => guarded(() => app.refreshDevices())}>
          キットの権限ログの公開を再試行
        </button>
      </div>
    {/if}

    <div class="actions">
      <button type="button" class="add-device" onclick={() => void sheets.open("add")}>
        <Icon name="plus" /> 端末を追加する
      </button>
    </div>

    <h2 class="section">復旧キット</h2>
    <ul class="list">
      <li class="linked">
        <button type="button" class="rowlink" onclick={() => void sheets.open("kit")}>
          <span class="ic"><Icon name="key" /></span>
          <span class="tx">
            <b>復旧キット</b>
            <span>
              {kitCount === undefined
                ? ""
                : kitCount === 0
                  ? kitMaking
                    ? "作成中です・"
                    : "まだありません・"
                  : `${kitCount} 件・`}全端末を失ったときの最後の手段
            </span>
          </span>
          <span class="go"><Icon name="chev" /></span>
        </button>
      </li>
    </ul>
    {#if incoming.length > 0}
      <p class="muted">この端末から申請した移管があります。</p>
    {/if}
  {/if}
</main>

{#if sheets.sheet?.kind === "kit"}
  <RecoveryKitSheet controller={sheets} count={kitCount} making={kitMaking} onDevicesPage />
{:else if sheets.sheet?.kind === "device" && detail !== undefined}
  {@const device = detail}
  <DeviceDetailSheet
    controller={sheets}
    {device}
    {self}
    {now}
    current={list?.current_kit_generation}
    pending={kitPublicationPending(device)}
    {stale}
    {unchecked}
    {busy}
    gate={revocation.gate.state}
    onRecheck={() => {
      revocation.gate.recheck();
    }}
    error={messages.device.error}
    notice={messages.device.notice}
    onRevoke={() => {
      revocation.ask(device);
    }}
    onCancelGrace={() => void revocation.cancelGrace(device)}
  />
{:else if sheets.sheet?.kind === "add"}
  <!-- 結果の文はシートの上の方に出る。下のボタンを押した利用者にも見えるようにする（`broughtIntoView`）。 -->
  <Sheet controller={sheets} title="端末を追加" full>
    <p class="warning">
      <span class="note-title">心当たりのある端末だけ追加してください</span>
      追加した端末は、あなたの署名の持ち分の一部を持ちます。知らない QR は読み取らないでください。
    </p>
    {#if messages.add.error}<p class="error" role="alert" use:broughtIntoView={messages.add.error}>
        {messages.add.error}
      </p>{/if}
    {#if messages.add.error === KIT_STORAGE_LOST}<button
        type="button"
        onclick={() => location.reload()}
      >
        再読み込み
      </button>{/if}
    {#if formError}<p class="error" role="alert" use:broughtIntoView={formError}>
        {formError}
      </p>{/if}
    {#if addNotice}<p class="success" role="status" use:broughtIntoView={addNotice}>
        {addNotice}
      </p>{/if}
    {#if handingOver && shown === undefined}<p role="status">{HANDING_OVER}</p>{/if}
    {#if formNotice}<p class="success" role="status">{formNotice}</p>{/if}
    {#if kitJob === undefined && !kitPreparing && !stale && visible.some(kitInProgress)}
      <!-- この画面は待っていない（控えも無い）。だれの試みかは分からないので、一覧の行と同じことだけを言う。 -->
      <p class="notice">作成中の復旧キットが一覧にあります。{KIT_ROW_NOTE}</p>
    {/if}
    <p class="muted">
      新しい端末の「この端末を追加してもらう」に出るコード（rime-pair:…）を貼り付けます。
      復旧キットの場合は、キットのページで「最初のキットを作る・作り直す」を選んでコードを作り、ここで種類を「復旧キット」にしてください。
    </p>
    {#if shown !== undefined}
      <D1SasPanel attempt={shown} controller={sheets} onReset={resetSas} />
      {#if handingOver}<p role="status">{HANDING_OVER}</p>{/if}
    {:else}
      <details>
        <summary>停止した端末からの照合情報</summary>
        <label for="add-log-basis">停止した端末の診断に出る照合情報</label>
        <textarea id="add-log-basis" bind:value={logBasis} spellcheck="false" rows="2"></textarea>
      </details>
      <form
        autocomplete="off"
        onsubmit={(event) => {
          event.preventDefault();
          void add();
        }}
      >
        <label for="invite">招待コード</label>
        <textarea
          id="invite"
          bind:value={invite}
          required
          spellcheck="false"
          rows="3"
          placeholder="rime-pair:…"></textarea>
        {#if scanning}
          <QrScanner
            onText={scanned}
            pasteHint="招待コードを貼り付けてください。"
            onFailure={(message) => {
              scanning = false;
              formError = message;
            }}
            onCancel={() => {
              scanning = false;
            }}
          />
        {/if}
        <div class="actions">
          <button
            type="button"
            class="secondary"
            onclick={startScan}
            disabled={busy || scanning || kitJob !== undefined}
          >
            QR を読み取る
          </button>
        </div>
        <label for="dname">名前</label>
        <input
          id="dname"
          type="text"
          bind:value={name}
          maxlength="64"
          placeholder="例: 仕事用のパソコン"
          aria-describedby="dname-hint"
        />
        <p class="muted" id="dname-hint">名前は、空でもかまいません。</p>
        <label for="kind">種類</label>
        <select id="kind" bind:value={kind}>
          <option value="browser">ブラウザ</option>
          <option value="recovery_kit">復旧キット</option>
        </select>
        <div class="actions">
          <button
            type="submit"
            disabled={busy ||
              scanning ||
              kitJob !== undefined ||
              qrJob !== undefined ||
              sasPending ||
              invite.trim() === "" ||
              load?.full === true}
          >
            追加する
          </button>
        </div>
      </form>
      {#if kind === "browser" && !scanning && !qrJob && !qrStarting && !kitJob}
        {#if sasPending}
          <!-- 閉じた試行の `run` が返るまで、新しい開始を抑止する（2.7）。 -->
          <p class="notice" role="status">{sasWaitLine}</p>
        {/if}
        {#key entryKey}
          <SasCodeEntry disabled={busy || load?.full === true || sasPending} onSubmit={startSas} />
        {/key}
      {/if}
    {/if}
    {#if qrStarting}
      <button type="button" class="secondary" onclick={stopAdding}>追加を中止</button>
    {:else if qrJob}
      <button type="button" class="secondary" onclick={stopAdding}>追加をやめる</button>
    {/if}
    {#if kitJob && !waitingForKit}
      {@const job = kitJob}
      <button type="button" onclick={() => settleKit(job)}>キットの権限ログの公開を再試行</button>
    {/if}
    {#if abandonable}
      {@const job = abandonable}
      <p>{KIT_LOST_NOTE}</p>
      <button
        type="button"
        class="secondary"
        disabled={kitClosing !== undefined}
        onclick={() => {
          askGiveUp(job);
        }}
      >
        {kitClosing === undefined ? "このキットをやめる" : "やめています…"}
      </button>
    {:else if kitJob && waitingForKit && kitJob.giveUp === undefined && kitProgress(list, kitJob, now) === "waiting"}
      <p>{KIT_WAIT_LIMIT_NOTE}</p>
    {/if}
  </Sheet>
{/if}

<style>
  .devices > li.linked {
    flex-direction: column;
    align-items: stretch;
    gap: 0;
  }

  /* 行の文（`.list .tx span` は段落の形）の中の「この端末」の札は、札の形のまま名前の横に置く。 */
  .devices .tx b .badge {
    display: inline-flex;
    margin-left: 0.4rem;
    color: var(--ok);
    font-size: 0.78rem;
    line-height: 1;
    vertical-align: middle;
  }

  .row-note {
    margin: 0 0.9rem 0.75rem;
  }

  .revoked {
    margin: 0 0.25rem 0.8rem;
  }

  .add-device {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.4rem;
  }
</style>

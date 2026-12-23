/* oxlint-disable eslint/max-lines, eslint/max-classes-per-file, import/max-dependencies -- 試行の段階・止め方・閉じた後の文（4.3 の契約 1〜5）と、止めた要求の理由の物を一か所に置く */
/**
 * D1 の照合（SAS）の試行（docs/ui-s5-plan.md 2 章・docs/ui-sheets.md 4.3 の契約）。ページ（`/devices`）が持ち、
 * シートの中の部品（`D1SasPanel.svelte`）は表示だけをする。
 *
 * - 試行は照合を始めるたびに作る（id は画面の中の id）。段階は前にしか進まない（2.1）。
 * - 止めるのは、制御の確かめの窓で決めたとき（ガードの `stop`、2.2）だけ。照合の前は、要求ごとの理由の物
 *   （`StopRequested`）を記録してから `controls.reject()` か `local.abort(reason)` を呼び、その呼び出しの中で終端を
 *   受けたか（または `run` が同じ物で終わったか）で「この要求が終端を決めた」を確かめる（2.4）。照合済みは、いつも
 *   `local.abort()`（2.2）。
 * - 閉じた後の文（一覧の上）は確かめてから: 照合の前に止めた試行は `run` の終わりで 2.4 の表、照合済みで閉じた試行は
 *   `run` の後に読み直した一覧で 2.5 の表。どちらも、確かめが終わるまでは結果を言わない一行（L73）。
 * - 古い試行の結果は、その試行の物にだけ書く（ページは試行を物で区別し、新しい試行を始めたら前の文を消す）。
 */
import type { DeviceList } from "@rime/api-types";
import { QrRetainedClosed } from "../account/qr-pin.ts";
import type { AbortReason, SasView } from "../pairing/sas-driver.ts";
import { SasFirstFailure } from "../pairing/sas-start.ts";
import { RegistrationBusy, SasStartRejected } from "../storage/index.ts";
import type { Account } from "./account-flow.ts";
import type { SasStage } from "./device-sheets.ts";
import { describeError } from "./messages.ts";
import { attemptAdded, type BrowserOffer } from "./qr-offer.ts";
import { SasEnded, type SasControls, type SasUi } from "./sas-flow.ts";
import { REGISTRATION_BUSY_TEXT } from "./registration-busy.ts";
import { ignore, sleep } from "./time.ts";

/** 段階の順（2.1。前にしか進まない）。 */
const ORDER: readonly SasStage[] = [
  "preparing",
  "waiting",
  "comparing",
  "waiting-mac",
  "verified",
  "completing",
  "ending",
  "ended",
];

/** 閉じた後の一覧の上の文（docs/ui-s5-plan.md 2.3〜2.5・2.7。L73: 確かめたことだけ）。 */
export const SAS_TEXT = {
  added: "端末が追加されました。",
  stopping: "照合を止めています…",
  stopped: "照合を中止しました。この端末からは追加を進めていません。",
  endedUnattributed: "照合は終わりました。この端末からは追加を進めていません。",
  stopOverdue: "照合を止めたかを確かめられませんでした。",
  stoppedAfterVerified:
    "この端末の追加の手順を止めました。ここまでに送った分で追加が済むことがあります。追加が済んだかは、このシートを閉じたあと一覧で確かめます。",
  stoppingAfterVerified: "追加の手順を止めています…",
  stopUnconfirmed:
    "追加の手順を止めたかを、時間内に確かめられませんでした。通信の状態を確認してください。このシートは閉じられます。",
  checking: "追加が済んだかを確かめています…",
  addedConfirmed: "端末が追加されました（確かめました）。",
  peerActive: "一覧ではこの端末が有効です。この操作で追加が済んだかは確かめられていません。",
  absent: "追加が済んだかは、まだ確かめられていません。",
  unreadable: "一覧を更新できませんでした。追加が済んだかは、確かめられていません。",
  noPeer: "追加が済んだかは確かめられていません。端末の一覧で確かめてください。",
  checkOverdue: "追加が済んだかは、まだ確かめられていません。",
  waitStopping: "前の照合を止めています。終わるまで待ってください。",
  waitAdding: "前の追加の手順を止めています。終わるまで待ってください。",
  slotReturned: "この照合では、1 日の照合の回数を使っていません。",
} as const;

/** 待ち時間の上限（2.7）。越えたら一覧の上の文だけを替える（抑止は `run` が返るまで続ける）。 */
export const SAS_SETTLE_LIMIT_MS = 20_000;

/**
 * 閉じた後の、照合の画面の理由の文（`SasComparison.svelte` の文から、シートの操作を言う句〔「照合画面を閉じて、」
 * など〕を除いた形。2.4 の判定の表の 2 行目）。
 */
const CLOSED_REASONS: Record<AbortReason, string> = {
  cancelled: "この端末で中止しました。",
  "peer-cancelled": "中継で相手側の中止通知を受け取りました。",
  mismatch: "照合に失敗しました。途中の値が合いませんでした。最初からやり直してください。",
  "local-incomplete":
    "この端末で照合を完了できませんでした。登録には進んでいません。最初からやり直してください。",
  expired: "10 分が過ぎました。最初からやり直してください。",
  "relay-closed":
    "中継の受け渡しが終わりました（時間切れ、または見つかりません）。新しい照合コードで最初からやり直すか、QR の招待コードで追加してください。",
  "local-preparation-failed":
    "この端末で照合の準備を終えられませんでした。新しい照合コードを作ってください。",
  "local-failed":
    "この端末で次の通信を準備できませんでした。照合を終了しました。最初からやり直してください。",
  "publish-unconfirmed":
    "照合コードの作成を中継が受け付けたかどうかを確認できませんでした。新しい照合コードを作るか、QR の招待コードで追加してください。この作成も試みた記録として数えるため、しばらく待つ必要があることがあります。",
  "clock-failed":
    "この端末と中継の時刻合わせを完了できませんでした。照合を終了しました。最初からやり直してください。",
  "publish-incomplete":
    "照合コードの作成を完了できませんでした。新しい照合コードを作るか、QR の招待コードで追加してください。",
  "exchange-unconfirmed":
    "中継とのやり取りの結果を確認できませんでした。照合を終了しました。最初からやり直してください。",
  "publish-rate-limited":
    "中継が照合コードの作成を制限しました。時間をおいて照合コードを作るか、QR の招待コードで追加してください。",
  "relay-rejected": "中継に受け付けられませんでした。最初からやり直してください。",
  closed: "この試行は閉じられました。",
};

/** 止めた要求ごとの理由の物（2.4 の 2）。同じ realm の `Error` の子（取引の `asError` が置き換えない）。 */
export class StopRequested extends Error {
  constructor(
    readonly attempt: string,
    readonly stage: SasStage,
  ) {
    super("stop requested");
    this.name = "StopRequested";
  }
}

/** 失敗の文（UI-S5 6.2・SAS-C 7.3）。 */
function knownFailure(cause: unknown, closed: boolean): string | undefined {
  if (cause instanceof SasFirstFailure) {
    const messages = {
      missing:
        "中継でこの照合コードの試行を確認できませんでした。数字を見直してもう一度入力するか、追加する端末で新しいコードを作ってください。",
      busy: "中継が混み合っていて、この照合を始められませんでした。時間をおいてもう一度入力するか、QR の招待コードで追加してください。",
      connection:
        "中継との通信を完了できませんでした。もう一度入力するか、QR の招待コードで追加してください。",
    };
    return messages[cause.reason];
  }
  if (cause instanceof RegistrationBusy) return REGISTRATION_BUSY_TEXT;
  if (cause instanceof QrRetainedClosed)
    return "保持していた登録の終了を確認しました。新しい照合を始めてください。";
  if (cause instanceof Error && cause.message === "recovery_lock_unavailable")
    return "このブラウザでは端末を安全に追加するための機能が利用できません。";
  if (cause instanceof SasStartRejected) {
    const minutes = Math.ceil((cause.retryAfterMs ?? 0) / 60_000);
    const messages = {
      budget: "このブラウザでの照合は 24 時間に 3 回までです。時間をおいてお試しください。",
      used: "使用済みの照合コードです。新しい端末でコードを作り直してください。",
      clock: "試行の記録より端末の時計が戻っています。日時を確認してください。",
      mailboxes: closed
        ? `この端末に最近の照合コードの作成を試みた記録が 2 件以上あります。約 ${minutes} 分待ってから照合コードを作るか、QR の招待コードで追加してください。`
        : `この端末に最近の照合コードの作成を試みた記録が 2 件以上あります。約 ${minutes} 分待ってから照合コードを作るか、照合画面を閉じて QR の招待コードで追加してください。`,
    };
    return messages[cause.reason];
  }
  return undefined;
}

/** シートの中の失敗の文（`SasEnded` の理由は照合の画面が出す）。 */
export function sheetFailure(cause: unknown): string {
  if (cause instanceof SasEnded) return "";
  const known = knownFailure(cause, false);
  if (known !== undefined) return known;
  if (cause instanceof DOMException && ["AbortError", "TimeoutError"].includes(cause.name))
    return "追加の結果を確認できませんでした。新しい照合コードでやり直してください。";
  return describeError(cause);
}

/**
 * 閉じた後の、本来の失敗の理由の文（2.4 の表の 2 行目）。理由を言えない終わり方（`StopRequested`・`AbortError`・
 * `TimeoutError`）は `undefined`（3 行目の「照合は終わりました。…」）。
 */
export function closedFailure(cause: unknown): string | undefined {
  if (cause instanceof SasEnded) return CLOSED_REASONS[cause.reason];
  const known = knownFailure(cause, true);
  if (known !== undefined) return known;
  if (cause instanceof StopRequested) return undefined;
  if (cause instanceof DOMException) return undefined;
  return describeError(cause);
}

/** 試行の処理（`offerSas` を含む）。`offered` は `offerSas` が返った job を渡す。 */
export type AttemptRunner = (
  ui: SasUi,
  signal: AbortSignal,
  offered: (job: BrowserOffer) => void,
) => Promise<void>;

/** 閉じた後の読み直しに使うもの（2.5）。ページが渡す（試験は差し替える）。 */
export interface AttemptEnv {
  /** 試行のアカウントの API で、副作用の無い一覧の取得。 */
  read(account: Account): Promise<DeviceList>;
  /**
   * 表示のための一覧の更新。応答の `account_id` が試行のアカウントと同じときだけ代入し、真を返す（11.2 の S5b）。
   * 違う・失敗したら代入せず偽。`live` が偽（試行が失効した: 新しい試行・次の追加を始めた、BFCache から戻った、
   * ページを離れた）なら、応答を一覧に代入しない（直し 1 の F2。代入の直前に確かめる）。
   */
  display(account: Account, live: () => boolean): Promise<boolean>;
  /** 今のアカウント（替わったら読み直しは「読めなかった」）。 */
  current(): Account | undefined;
  /** 待ち時間の上限（既定 `SAS_SETTLE_LIMIT_MS`）。 */
  limitMs?: number;
}

/** ドライバの終端（2.1）。最初の一回だけ固定する。 */
type Terminal =
  | { kind: "verified" }
  | { kind: "aborted"; reason: AbortReason | undefined; byStop: boolean };

/** 止めると決めた要求（2.1 の `stop`）。 */
interface StopRecord {
  stage: SasStage;
  how: "abort" | "reject";
  reason: StopRequested;
  /** 照合の前のガードの停止（2.4 の 1 を満たして実行した）。 */
  before: boolean;
}

/** 読み直しの結果（2.5 の表）。 */
export type RecheckResult = "added" | "peer-active" | "absent" | "unreadable" | "no-peer";

/** 一覧の上に出す一行と、続ける手段。 */
export interface ListLine {
  text: string;
  tone: "success" | "notice" | "error";
  /** 「もう一度確かめる」を出す。 */
  retry?: true;
}

/** 読み直しの結果ごとの一行（2.5 の表）。 */
const RECHECK_LINES: Record<RecheckResult, ListLine> = {
  added: { text: SAS_TEXT.addedConfirmed, tone: "success" },
  "peer-active": { text: SAS_TEXT.peerActive, tone: "notice" },
  absent: { text: SAS_TEXT.absent, tone: "notice", retry: true },
  unreadable: { text: SAS_TEXT.unreadable, tone: "error", retry: true },
  "no-peer": { text: SAS_TEXT.noPeer, tone: "notice" },
};

export class D1SasAttempt {
  readonly id = crypto.randomUUID();
  readonly account: Account;
  /** 試行の signal（ページの寿命と、この試行だけの `local`）。 */
  readonly signal: AbortSignal;
  stage = $state<SasStage>("preparing");
  /** 照合の画面に出す view（試行の signal が止まった後は替えない）。 */
  view = $state.raw<SasView>();
  remaining = $state(0);
  /** シートの中の失敗の文。 */
  failure = $state("");
  /** 失敗の文の下の補足（SAS-C 7.3）。 */
  note = $state("");
  /** `run` がまだ返らない（リースを持っている）。 */
  running = $state(true);
  verifiedSeen = $state(false);
  peer = $state<string>();
  pairs = $state.raw<{ user: string; signer: string }>();
  /** `run` が成功で返った（`completed()` が真）。 */
  added = $state(false);
  /** シートが閉じた（精算に移った）。 */
  closed = $state(false);
  /** 閉じた後、待ち時間の上限を越えた（2.7）。 */
  overdue = $state(false);
  /** 照合済みで「中止する」を受け付けた（`run` がまだ返らない間。シートは閉じない）。 */
  stopping = $state(false);
  /** 中止を受け付けてから上限（`limitMs`）の間に `run` が返らなかった（出口を出す）。 */
  stopOverdue = $state(false);
  /** 2.4 の判定の文（照合の前に止めて、`run` が返った後）。 */
  verdict = $state<string>();
  recheck = $state<RecheckResult | "checking">();
  /** 止めると決めた要求（一回だけ）。 */
  stopRequest: StopRecord | undefined;
  terminal: Terminal | undefined;
  /** `run` の終わり（成功・失敗のどちらでも解ける）。 */
  readonly ran: Promise<void>;

  readonly #page: AbortSignal;
  readonly #local = new AbortController();
  readonly #env: AttemptEnv;
  #controls: SasControls | undefined;
  #within: "abort" | "reject" | undefined;
  #cause: unknown;
  #recheckSequence = 0;
  #retired = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #stopTimer: ReturnType<typeof setTimeout> | undefined;
  readonly #done = Promise.withResolvers<void>();

  constructor(account: Account, page: AbortSignal, env: AttemptEnv) {
    this.account = account;
    this.#page = page;
    this.#env = env;
    this.signal = AbortSignal.any([page, this.#local.signal]);
    this.ran = this.#done.promise;
  }

  /** `controls` がある（`waiting` の照合の画面）。 */
  get controlled(): boolean {
    return this.#controls !== undefined;
  }

  /** 試行の処理を走らせる（一回だけ）。 */
  async run(runner: AttemptRunner): Promise<void> {
    const ui: SasUi = {
      onView: (view) => {
        this.#onView(view);
      },
      onControls: (controls) => {
        this.#controls = controls;
        this.#tick();
      },
      onVerified: (peer) => {
        this.peer = peer;
      },
    };
    const timer = setInterval(() => {
      this.#tick();
    }, 1000);
    try {
      await runner(ui, this.signal, (job) => {
        if (job.pairs !== undefined) this.pairs = { ...job.pairs };
        this.#advance("completing");
      });
      this.added = true;
    } catch (cause) {
      this.#cause = cause;
      if (!this.#page.aborted) {
        // 照合済みで止めた（この端末の手順を止めただけ。追加が止まるとは言わない）。
        this.failure = this.stopping ? SAS_TEXT.stoppedAfterVerified : sheetFailure(cause);
        if (cause instanceof SasFirstFailure && cause.slotReturned)
          this.note = SAS_TEXT.slotReturned;
      }
    } finally {
      clearInterval(timer);
      clearTimeout(this.#stopTimer);
      this.running = false;
      this.#advance("ended");
      clearTimeout(this.#timer);
      this.#decide();
      this.#done.resolve();
    }
  }

  /** 確かめの窓で止めると決めた（ガードの `stop`。2.2・2.3 の「実行」）。 */
  stop(): void {
    const stage = this.stage;
    const reason = new StopRequested(this.id, stage);
    if (stage === "verified" || stage === "completing") {
      // 照合済み: 未終端を条件にせず、この端末の追加の手順と完了の待機を止める（契約 4。2.4 の証拠は使わない）。
      this.stopRequest ??= { stage, how: "abort", reason, before: false };
      if (this.running && !this.stopping) {
        // シートは閉じない。止めたことが確かめられる（`run` が返る）まで、上限の間だけ待つ。上限は閉じた後の精算と同じ
        // `SAS_SETTLE_LIMIT_MS`（2.7。止めた後の `run` が返るまでの待ち時間）。
        this.stopping = true;
        this.#stopTimer = setTimeout(() => {
          if (this.running) this.stopOverdue = true;
        }, this.#env.limitMs ?? SAS_SETTLE_LIMIT_MS);
      }
      this.#local.abort(reason);
      return;
    }
    if (stage === "ending" || stage === "ended" || this.stopRequest !== undefined) return;
    // 2.4 の 1: 終端の前で、ページの寿命が止まっていない（同期に確かめる。違えば実行しない）。
    if (this.terminal !== undefined || this.#page.aborted) return;
    const how = this.#controls !== undefined && stage !== "preparing" ? "reject" : "abort";
    this.stopRequest = { stage, how, reason, before: true };
    this.#within = how;
    try {
      if (how === "reject") this.#controls?.reject();
      else this.#local.abort(reason);
    } finally {
      this.#within = undefined;
    }
  }

  /** 「7 個とも同じ順で同じ」。 */
  match(): void {
    void this.#controls?.confirm().catch(() => {
      this.#local.abort();
    });
  }

  /** `comparing` の「違う・中止」（確かめずに止める。契約 1 の例外）。 */
  different(): void {
    this.#controls?.reject();
  }

  /** シートが閉じた（`shown` から `settling` へ。2.7）。 */
  markClosed(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.verifiedSeen && this.running)
      this.#local.abort(new StopRequested(this.id, this.stage));
    if (this.running) {
      this.#timer = setTimeout(() => {
        if (this.running) this.overdue = true;
      }, this.#env.limitMs ?? SAS_SETTLE_LIMIT_MS);
      return;
    }
    this.#decide();
  }

  /** 照合済みで閉じた試行の読み直し（2.5）。直列で、最後に始めたものだけを採る。 */
  async check(): Promise<void> {
    if (!this.closed || this.running || !this.verifiedSeen || this.added || !this.live) return;
    if (this.recheck === "checking") return;
    const peer = this.peer;
    if (peer === undefined) {
      this.recheck = "no-peer";
      return;
    }
    this.#recheckSequence += 1;
    const sequence = this.#recheckSequence;
    this.recheck = "checking";
    const result = await this.#read(peer).catch((): RecheckResult => "unreadable");
    if (sequence === this.#recheckSequence && this.live) this.recheck = result;
  }

  /**
   * 試行が今も画面の物か（直し 1 の F2: 試行の世代）。新しい試行・次の追加を始めた（`retire`）、BFCache から戻った・
   * ページを離れた（ページの寿命が止まった）試行は、読み直しの結果も共有の一覧への書き込みも捨てる。
   */
  get live(): boolean {
    return !this.#retired && !this.#page.aborted;
  }

  /** この試行を失効させる（ページが、新しい試行・次の追加を始めるときなどに呼ぶ）。 */
  retire(): void {
    this.#retired = true;
  }

  /** 一覧の上の一行（閉じた後だけ。一か所だけ、docs/ui-sheets.md 4.1）。 */
  get listLine(): ListLine | undefined {
    if (!this.closed) return undefined;
    if (this.added) return { text: SAS_TEXT.added, tone: "success" };
    if (this.verifiedSeen) return this.#checkLine();
    if (this.stopRequest?.before === true) {
      if (this.running)
        return { text: this.overdue ? SAS_TEXT.stopOverdue : SAS_TEXT.stopping, tone: "notice" };
      return { text: this.verdict ?? SAS_TEXT.endedUnattributed, tone: "notice" };
    }
    // 照合の前の失敗の終端の後に閉じた: 理由はシートの中だけ（2.3 の `ending`・`ended`）。
    return undefined;
  }

  #checkLine(): ListLine {
    if (this.running)
      return { text: this.overdue ? SAS_TEXT.checkOverdue : SAS_TEXT.checking, tone: "notice" };
    const recheck = this.recheck;
    // まだ読んでいない・読み直しの間。
    if (recheck === undefined || recheck === "checking")
      return { text: SAS_TEXT.checking, tone: "notice" };
    return RECHECK_LINES[recheck];
  }

  async #read(peer: string): Promise<RecheckResult> {
    const account = this.account;
    if (this.#env.current() !== account) return "unreadable";
    const list = await this.#env.read(account);
    if (this.#env.current() !== account) return "unreadable";
    const found = attemptAdded(list, { account: account.accountId, peer }, this.pairs);
    if (found === "mismatch") return "unreadable";
    // 失効した試行は、表示のための取り直しを始めない（直し 1 の F2）。
    if (!this.live) return "unreadable";
    // 表示のための取り直し: 応答のアカウントが違えば代入されず、肯定の文も言わない（11.2 の S5b）。代入の直前にも
    // 試行の失効を確かめる。
    if (!(await this.#env.display(account, () => this.live)) || this.#env.current() !== account)
      return "unreadable";
    return found;
  }

  /** `run` が返った・閉じた: 閉じていて `run` が返っていれば、文を決める（2.4・2.5）。 */
  #decide(): void {
    if (!this.closed || this.running) return;
    if (this.added) return;
    if (this.verifiedSeen) {
      void this.check();
      return;
    }
    const stop = this.stopRequest;
    if (stop?.before !== true) return;
    const terminal = this.terminal;
    const byStop =
      (terminal?.kind === "aborted" && terminal.byStop) ||
      (stop.how === "abort" && this.#cause === stop.reason);
    if (byStop) {
      this.verdict = SAS_TEXT.stopped;
      return;
    }
    this.verdict = closedFailure(this.#cause) ?? SAS_TEXT.endedUnattributed;
  }

  #onView(view: SasView): void {
    if (!this.signal.aborted) this.view = view;
    switch (view.phase) {
      case "waiting":
      case "comparing":
      case "waiting-mac":
        this.#advance(view.phase);
        break;
      case "verified":
        this.verifiedSeen = true;
        this.terminal ??= { kind: "verified" };
        this.#advance("verified");
        // 止めた後・閉じた後に照合済みへ進んだ: 中止の文を出さず、照合済みの行の実行を続ける（2.4 の表の 4 行目）。
        if (this.closed) this.#local.abort(new StopRequested(this.id, "verified"));
        break;
      case "aborted":
        if (this.terminal === undefined) {
          const within = this.#within;
          this.terminal = {
            kind: "aborted",
            reason: view.reason,
            // 2.4 の 2: この要求の呼び出しの中で、その要求が立てる終わり方を受けた。
            byStop:
              (within === "reject" && view.reason === "cancelled") ||
              (within === "abort" && view.reason === "closed"),
          };
        }
        if (!this.verifiedSeen) this.#advance("ending");
        break;
      case "publishing":
        break;
    }
  }

  #advance(next: SasStage): void {
    if (ORDER.indexOf(next) > ORDER.indexOf(this.stage)) this.stage = next;
  }

  #tick(): void {
    this.remaining = Math.ceil((this.#controls?.remainingMs() ?? 0) / 1000);
  }
}

/** 試行の処理の部品（ページの `runSas` と同じ順。結合試験も同じ関数を通す）。 */
export interface D1RunSteps {
  offerSas: (
    account: Account,
    sid: string,
    name: string,
    ui: SasUi,
    signal: AbortSignal,
  ) => Promise<BrowserOffer>;
  /** `offerSas` の前の確かめ（停止した端末の照合情報）。 */
  before?: (signal: AbortSignal) => Promise<void>;
  /** 追加が済んだ後の後片付け（始めるだけで待たず、成否を成功の根拠にしない。2.5）。 */
  after?: () => Promise<unknown>;
  /** `completed()` の確かめの間隔（ページは 3 秒）。 */
  pollMs: number;
}

/**
 * 試行の処理（今の `runSas` と同じ: `offerSas`、`completed()` の確かめの繰り返し、必ず `finish()`）。止め方と記録
 * だけが変わる（2.1 の最後）。試行の signal が `finish()` の後までに止まったら、成功でも例外で終える（閉じた試行は
 * 読み直しで決める）。
 */
export async function runD1Sas(
  account: Account,
  sid: string,
  name: string,
  steps: D1RunSteps,
  ui: SasUi,
  signal: AbortSignal,
  offered: (job: BrowserOffer) => void,
): Promise<void> {
  await steps.before?.(signal);
  const job = await steps.offerSas(account, sid, name, ui, signal);
  offered(job);
  try {
    /* oxlint-disable eslint/no-await-in-loop -- Poll this attempt's account and exact device. */
    while (!signal.aborted) {
      if (await job.completed()) {
        signal.throwIfAborted();
        // 追加はもう済んだ。後片付け（許可の公開など、通信が遅いと 1 分近くかかる）は待たずに「追加されました」と言う。
        void steps.after?.().catch(ignore);
        break;
      }
      await sleep(steps.pollMs, signal);
    }
    /* oxlint-enable eslint/no-await-in-loop */
  } finally {
    await job.finish().catch(ignore);
  }
  // リースの解放（`finish()`）を待つ間に閉じた（試行の signal が止まった）試行は、解放の前の観測を成功にしない。
  // 閉じた後の読み直し（2.5）で決める（直し 1 の F1。docs/ui-sheets.md 4.3 の契約 4）。
  signal.throwIfAborted();
}

/* oxlint-disable eslint/max-lines -- 3.2 の表の行（開く・閉じる・戻る・進む・拒否・確定の後の戻る）を一つの制御で扱う */
/**
 * ページ単位のシートの制御（docs/ui-sheets.md 2.3・2.5・3.2・3.3・3.4）。
 *
 * - 開いているシートの持ち主はこの制御。URL（`sheet=`）はその写しで、制御が確定したときだけ書き換える。
 *   URL が先に変わったとき（戻る・進む）は、制御が閉じてよいかを決めてから表示を変える。
 * - 履歴の印: 開くときの `page.state` に、この文書の起動ごとの id（`sheetDoc`）を入れる。今の項目の印が今の文書の
 *   id と同じなら「この文書で積んだ」項目で、閉じるときは `history.back()` を一回だけ通す（確定の後の戻る）。
 *   印が無い（直接リンク・古い URL・再読み込みの後）なら、`sheet=` を外した URL への置き換えで閉じる。
 * - ガード中の同じ文書の中の戻る（浅い popstate）は拒む: 部品を外さずに同じ URL を積み直し、確かめの窓を出す。
 *   浅くない遷移（リンク・`goto`・別のルートへの popstate）は `beforeNavigate` で取り消して確かめの窓を出す。
 *   通知からの着地（R1c）は取り消さない。文書を離れる遷移は守らない（L100。試験用のビルドだけ 4.4）。
 * - 拒んだ遷移では、ページの処理を止めない（止めるのは確かめの窓で決めたときと、ページを実際に離れたとき）。
 * - 開き始めから閉じる確定まで、承認の自動遷移を止める。閉じる確定で見直しを頼む（3.4）。
 *
 * 部品（`Sheet.svelte`）は、`sheet` があるときだけ描き、閉じ方の入力元を `requestClose` に渡す。
 */
import { beforeNavigate, goto, type BeforeNavigate } from "$app/navigation";
import { page } from "$app/state";
import { onDestroy, tick, untrack } from "svelte";
import { holdAutoNavigation, keepPage, landingInProgress } from "./auto-navigation.svelte.ts";
import { shouldBlockLeave } from "./leave-guard.ts";
import {
  sameTarget,
  sheetFromUrl,
  validTarget,
  withSheet,
  withoutSheet,
  type SheetKinds,
  type SheetTarget,
} from "./sheet-url.ts";

/** 閉じようとした入力元（2.3）。背景・引くは理由の一行だけ、ほかは確かめの窓。 */
export type CloseSource =
  | "close"
  | "escape"
  | "back"
  | "backdrop"
  | "drag"
  | "stop"
  | "navigate"
  /** シートの中の明示の操作の確かめ（失効など。`ask`）。シートは閉じない。 */
  | "action";

/** 長い操作の途中で閉じない間の決まり（4 章）。ページが、操作の段階から作る。 */
export interface SheetGuard {
  /** 確かめの窓の文が属する段階。確かめの窓を出している間に変わったら、窓を閉じて選び直してもらう。 */
  stage: string;
  /** 背景を押す・下に引くで閉じないときの一行。 */
  reason: string;
  /** 「×」に替える文（「中止」または「閉じる…」。L99）。 */
  closeLabel: string;
  title: string;
  body: string;
  /** 確かめの窓の「戻る」側（焦点を置く側）。 */
  stay: string;
  /** 確かめの窓の「中止して閉じる」「閉じる」。 */
  leave: string;
  /** 試験用のビルドだけで、文書を離れる遷移の確かめ（`beforeunload`）を効かせる（4.4）。 */
  protectLeave?: boolean;
  /** 「中止して閉じる」を選んだときに操作を止める（止められる操作だけ）。 */
  stop?: () => void;
  /**
   * 別のルートへ移るとき（リンク・`goto`・別のルートへの popstate）の確かめの窓の文。無ければ `title`・`body`・`leave`
   * のまま（docs/ui-s6-plan.md 2.1 の G-send の「離れる文」）。
   */
  away?: { title: string; body: string; leave: string };
  /**
   * 真なら、このガードの間もシートの中の操作の確かめ（`ask`）を開く（docs/ui-s6-plan.md 2.7 の 1。権限の未確定の間に
   * 切断・ブロックを選べる）。既定（なし）は、ガードの間は `ask` を開かない。
   */
  allowAsk?: boolean;
  /**
   * 確かめの窓を出さずに閉じない（4.2 の失効の送信中など、短い送信の間）。五つの手段のどれでも閉じず、理由の
   * 一行（`reason`）だけを出す。アプリの中の遷移も取り消して理由の一行を出す（通知の着地は止めない）。
   * `title`・`body`・`stay`・`leave` は使わない。
   */
  hold?: boolean;
  /**
   * 進行中の操作の間は閉じない（docs/ui-sheets.md 4.1 の「進行中の閉じない決まり」）。シートは閉じる手段を出さない:
   * 「×」を描かず、Esc・戻る・背景・下に引く・アプリの中の遷移のどれでも閉じず、理由の一行（`reason`）だけを出す。
   * 出口は、ページの明示の「中止する」（`requestClose("stop")`）だけ。確かめの窓（`title`・`body`・`stay`・`leave`）の
   * 後に `stop` を呼ぶが、**シートは閉じない**。操作が終わった・失敗した・中止できた・中止の上限を越えた（ページが
   * ガードを替える・外す）ときに、ふつうの閉じ方に戻る。
   */
  lock?: boolean;
}

/** シートの中の明示の操作の確かめ（1 章: 端末の失効の `window.confirm` の置き換え）。 */
export interface SheetQuestion {
  /** 文が属する対象と段階。確かめの窓を出している間に `current()` と食い違ったら、窓を閉じて選び直してもらう。 */
  stage: string;
  title: string;
  body: string;
  /** 「戻る」側（焦点を置く側）。 */
  stay: string;
  /** 実行する側。 */
  leave: string;
  /**
   * 確かめの窓を出している間に対象と段階が変わったとき、標準の `STAGE_CHANGED` の替わりに出す文（docs/ui-s6-plan.md
   * 2.7 の 2）。窓を閉じるのも文を出すのも、制御の一か所だけ。
   */
  changed?: string;
}

export interface OpenSheet extends SheetTarget {
  /** URL から開いた（ページのボタンからではない）。閉じたときの焦点はページの `h1`。 */
  fromUrl: boolean;
}

export interface Confirming {
  source: CloseSource;
  guard: SheetGuard;
}

export type Availability = "pending" | "ok" | "missing";

export interface SheetControllerOptions {
  /** このページのパス（例: `/devices`）。ほかのパスにいる間は何もしない。 */
  path: string;
  kinds: SheetKinds;
  /** 今のガード。`$derived` などの反応する値から返す。 */
  guard?: () => SheetGuard | null;
  /**
   * URL から開くとき（直接リンク・再読み込み・進む）に、開けるかを決める（3.3）。起動中・一覧の読み込み中は
   * `"pending"` を返す。その間は `sheet=` を消さない。
   */
  available?: (target: SheetTarget) => Availability;
  /**
   * シートの開閉に依らない、ページの単位の、文書を離れる遷移の確かめの条件（docs/ui-s6-plan.md 3 章）。開いている
   * シートのガードの `protectLeave` との論理和を、一度だけ `shouldBlockLeave` に通す。出荷のビルドでは効かない。
   */
  leave?: () => boolean;
  /**
   * シートの開閉に依らない、ページの進行中の操作と編集。真の間は、前面に戻ったときの着地（t541、3.4）で離れない。
   * 開いているシートのガードは、制御が自分で読む。
   */
  working?: () => boolean;
}

export const STAGE_CHANGED = "状態が変わりました。もう一度選んでください。";
export const CANNOT_OPEN = "この画面は開けませんでした。";
const BACK_TIMEOUT_MS = 1000;
/** アプリの中の遷移を進行中とみなす上限（終わり〔`complete`〕が来ないとき）。 */
const NAVIGATION_WINDOW_MS = 10_000;

declare const RIME_NOTIFICATION_PROBE: boolean;

/** この文書の起動ごとの id。再読み込みのあとは別の値になる。 */
const docId = crypto.randomUUID();
let sequence = 0;

declare global {
  namespace App {
    interface PageState {
      sheetDoc?: string;
      sheetSeq?: number;
    }
  }
}

type Busy = "idle" | "opening" | "restacking" | "closing";

// oxlint-disable-next-line eslint/max-classes-per-file -- the controller is one class
export class SheetController {
  /** 開いているシート。`null` なら閉じている。 */
  sheet = $state.raw<OpenSheet | null>(null);
  /** 確かめの窓。 */
  confirming = $state.raw<Confirming | null>(null);
  /** シートの上の一行（閉じない理由・状態が変わった）。 */
  notice = $state<string | null>(null);
  /** ページの上の一行（「この画面は開けませんでした」）。 */
  pageNotice = $state<string | null>(null);
  /** 試験と読み取り用。 */
  busy = $state<Busy>("idle");
  /** 確かめの窓を開き直す合図（Esc で閉じられたシートを開き直したとき）。 */
  raise = $state(0);

  readonly #options: SheetControllerOptions;
  #opener: HTMLElement | null = null;
  #returnFocus: HTMLElement | null = null;
  #retry: (() => void) | undefined;
  /**
   * 今の `notice` が、ガードの理由の一行（背景・引く・`hold`）なら、その段階。段階が終わったら（ガードが外れた・
   * 別の段階に進んだ）消す。選び直しの文（`STAGE_CHANGED`）は段階に結び付けず、残す（2.3）。
   */
  #reasonStage: string | null = null;
  /** `ask` の確かめの窓の、今の段階と実行と、段階が変わったときの文。 */
  #question: { current: () => string | null; run: () => void; changed?: string } | undefined;
  #pendingBack: { expected: string; timer: ReturnType<typeof setTimeout> } | undefined;
  #ownHref: string | undefined;
  #allowNext = false;
  #confirmed = false;
  #release: (() => void) | undefined;
  #destroyed = false;
  /**
   * 文書を離れる遷移（R1c の SW の navigate・`location.assign` など。`beforeunload` の `leave`）が始まった。
   * ページからは遷移の終わり（応答の待ち・取り消し・204 など）が見えないので、時間では外さない。外すのは、
   * bfcache から戻った（`pageshow` の `persisted`。前の遷移は終わっていた）ときだけ。
   */
  #leaving = false;
  /** 進行中のアプリの中の遷移（`goto`・リンク・R1c の `navigateLanding` など）の数と、最後に始まった時刻。 */
  #navigations = 0;
  #navigationAt = Number.NEGATIVE_INFINITY;

  constructor(options: SheetControllerOptions) {
    this.#options = options;
    beforeNavigate((navigation) => {
      this.#beforeNavigate(navigation);
    });
    $effect(() => {
      // URL と履歴の state の変化（浅い popstate・浅い goto・ふつうの遷移）で、制御と URL を合わせる。
      void page.url;
      void page.state;
      void page.shallow;
      const target = sheetFromUrl(new URL(location.href), options.kinds);
      const availability =
        target === null || target === "invalid" ? "ok" : (options.available?.(target) ?? "ok");
      untrack(() => {
        this.#sync(availability);
      });
    });
    this.#followStages(options);
    $effect(() => {
      // ガードが外れたら（長い操作が終わった）、開いているシートが今も開けるかを照合し直す。ガード中に開けなく
      // なった（表示中の失効など）シートは、ここで 3.3 のふつうの閉じ方で閉じる（先に始まった遷移を優先する分岐を
      // 通る）。
      if ((options.guard?.() ?? null) !== null) return;
      untrack(() => {
        if (this.sheet !== null) this.#sync();
      });
    });
    const restored = (event: PageTransitionEvent): void => {
      if (event.persisted) this.#leaving = false;
    };
    addEventListener("pageshow", restored);
    const release = keepPage(
      () =>
        options.working?.() === true ||
        this.busy !== "idle" ||
        this.#pendingBack !== undefined ||
        (this.sheet !== null && this.#guard() !== null),
    );
    onDestroy(() => {
      release();
      removeEventListener("pageshow", restored);
      this.#destroyed = true;
      if (this.#pendingBack !== undefined) clearTimeout(this.#pendingBack.timer);
      this.#pendingBack = undefined;
      this.#release?.();
      this.#release = undefined;
    });
  }

  /** 段階の変化に、確かめの窓と理由の一行を合わせる（2.3）。 */
  #followStages(options: SheetControllerOptions): void {
    $effect(() => {
      // 確かめの窓を出している間に段階が変わったら、窓を閉じて選び直してもらう。
      const confirming = this.confirming;
      if (confirming === null || this.#stageMatches(confirming)) return;
      untrack(() => {
        this.#dismissConfirm(this.#changedText(confirming));
      });
    });
    $effect(() => {
      // ガードの理由の一行は、その段階の間だけ出す（「送っています…」が送信の後に残らない）。
      const stage = options.guard?.()?.stage ?? null;
      untrack(() => {
        this.#expireReason(stage);
      });
    });
  }

  /** ガードがあり、まだ確かめの窓で閉じると決めていない。 */
  get guarded(): boolean {
    return !this.#confirmed && this.#guard() !== null;
  }

  get guard(): SheetGuard | null {
    return this.#guard();
  }

  /** ページのボタンから開く（通常の push）。 */
  async open(kind: string, params: Readonly<Record<string, string>> = {}): Promise<void> {
    if (this.sheet !== null || this.busy !== "idle" || this.#pendingBack !== undefined) return;
    const target = { kind, params };
    // 表に無い種類・定義していない引数・形の違う値は開かない（URL と履歴に書かない。3.1）。
    if (!validTarget(this.#options.kinds, target)) return;
    this.#hold();
    const active = document.activeElement;
    this.#opener = active instanceof HTMLElement && active !== document.body ? active : null;
    this.pageNotice = null;
    this.notice = null;
    this.#reasonStage = null;
    this.sheet = { ...target, fromUrl: false };
    await this.#step("opening", () =>
      this.#own(withSheet(new URL(location.href), this.#options.kinds, target), {
        state: { sheetDoc: docId, sheetSeq: (sequence += 1) },
      }),
    );
  }

  /** シートからシートへ（置き換え。印は元の項目のものを引き継ぐ）。ガード中は移れない（2.5）。 */
  async switchTo(kind: string, params: Readonly<Record<string, string>> = {}): Promise<void> {
    const current = this.sheet;
    if (current === null || this.busy !== "idle" || this.guarded) return;
    const target = { kind, params };
    if (!validTarget(this.#options.kinds, target)) return;
    this.notice = null;
    this.#reasonStage = null;
    // 今のシートを閉じてから開く（重ねない）。その間に URL の照合が走っても、元のシートを開き直さない。
    await this.#step("opening", async () => {
      this.sheet = null;
      await tick();
      this.sheet = { ...target, fromUrl: current.fromUrl };
      await this.#own(withSheet(new URL(location.href), this.#options.kinds, target), {
        replace: true,
        state: { ...page.state },
      });
    });
  }

  /** 閉じる（2.3）。ガード中は、入力元しだいで理由の一行か確かめの窓。 */
  requestClose(source: CloseSource): void {
    if (this.sheet === null || this.busy !== "idle" || this.#pendingBack !== undefined) return;
    const guard = this.guarded ? this.#guard() : null;
    if (guard === null) {
      void this.#commitClose();
      return;
    }
    if (guard.lock === true) {
      // 進行中の操作: 出口は明示の「中止する」だけ。ほかは理由の一行（確かめの窓も出さない）。
      if (source === "stop") this.#showConfirm(source, guard);
      else this.#showReason(guard);
      return;
    }
    if (source === "backdrop" || source === "drag" || guard.hold === true) {
      this.#showReason(guard);
      return;
    }
    this.#showConfirm(source, guard);
  }

  /**
   * シートの中の明示の操作を、確かめの窓で確かめてから行う（1 章: 端末の失効）。シートは閉じない。`current` は
   * 今の対象と段階（`question.stage` と同じなら、窓の文が今に合っている）。食い違ったら実行せずに選び直してもらう。
   */
  ask(question: SheetQuestion, current: () => string | null, run: () => void): void {
    if (this.sheet === null || this.busy !== "idle" || this.confirming !== null) return;
    const guard = this.#guard();
    if ((guard !== null && guard.allowAsk !== true) || current() !== question.stage) return;
    this.#question = {
      current,
      run,
      ...(question.changed === undefined ? {} : { changed: question.changed }),
    };
    this.#showConfirm("action", {
      stage: question.stage,
      reason: "",
      closeLabel: "",
      title: question.title,
      body: question.body,
      stay: question.stay,
      leave: question.leave,
    });
  }

  /** 確かめの窓の「戻る」側。シートに戻り、処理はそのまま続く。 */
  stay(): void {
    this.#dismissConfirm(null);
  }

  /** 確かめの窓の「中止して閉じる」「閉じる」。段階が変わっていたら実行しない。 */
  leave(): void {
    const confirming = this.confirming;
    if (confirming === null) return;
    if (confirming.source === "action") {
      const question = this.#question;
      if (question === undefined || !this.#stageMatches(confirming)) {
        this.#dismissConfirm(this.#changedText(confirming));
        return;
      }
      this.#dismissConfirm(null);
      question.run();
      return;
    }
    const guard = this.#guard();
    if (guard === null || guard.stage !== confirming.guard.stage) {
      this.#dismissConfirm(STAGE_CHANGED);
      return;
    }
    if (guard.lock === true) {
      // 中止するだけ。シートは閉じない（ガードは、ページが操作の状態から替える・外す）。
      this.#retry = undefined;
      this.confirming = null;
      guard.stop?.();
      return;
    }
    const retry = this.#retry;
    this.#retry = undefined;
    this.confirming = null;
    this.#confirmed = true;
    guard.stop?.();
    if (retry !== undefined) {
      this.#allowNext = true;
      retry();
      return;
    }
    void this.#commitClose();
  }

  /** `<dialog>` がこちらの指示なしに閉じた（Chromium の close watcher で Esc が取り消せなかったなど）。 */
  dialogClosed(reopen: () => void): void {
    if (this.sheet === null || this.#destroyed) return;
    if (this.guarded) {
      reopen();
      this.raise += 1;
      if (this.confirming === null) this.requestClose("escape");
      return;
    }
    this.requestClose("escape");
  }

  /** 確かめの窓がこちらの指示なしに閉じた（Esc）。「戻る」側と同じ。 */
  confirmClosed(): void {
    if (this.confirming !== null) this.stay();
  }

  /**
   * 確かめの窓の文が、今の段階に合っている。閉じるときの窓はガードの段階、シートの中の操作の確かめ（`ask`）は
   * その対象と段階と比べる（2.3）。
   */
  #stageMatches(confirming: Confirming): boolean {
    if (confirming.source === "action") return this.#question?.current() === confirming.guard.stage;
    return this.#guard()?.stage === confirming.guard.stage;
  }

  #guard(): SheetGuard | null {
    return this.#options.guard?.() ?? null;
  }

  /** 段階が変わったときの文（操作の確かめに `changed` があればそれ、ほかは標準の文）。 */
  #changedText(confirming: Confirming): string {
    return confirming.source === "action"
      ? (this.#question?.changed ?? STAGE_CHANGED)
      : STAGE_CHANGED;
  }

  #hold(): void {
    this.#release ??= holdAutoNavigation();
  }

  #unhold(): void {
    const release = this.#release;
    this.#release = undefined;
    release?.();
  }

  async #own(target: URL, options: { replace?: boolean; state: App.PageState }): Promise<void> {
    // 通知の着地の合図（`#approve&…`・`#probe=`）は、着地の側（notification-landing）だけが読んで消す。ページの
    // 部品の初期化（この制御）は、ルートの `onMount` の着地の読み取りより先に走ることがあるので、合図が残った
    // URL から作った行き先にそれを書き戻さない（退けた合図が、置き換えの後の URL と履歴に戻らないように。3.4）。
    // ふつうのアンカーは残す。`#probe=` は検証のビルドだけの合図（既定のビルドでは、ふつうのアンカー）。
    const url = new URL(target);
    if (
      url.hash.startsWith("#approve&") ||
      (RIME_NOTIFICATION_PROBE && url.hash.startsWith("#probe="))
    )
      url.hash = "";
    this.#ownHref = url.href;
    try {
      await goto(url, { shallow: true, replace: options.replace ?? false, state: options.state });
    } finally {
      this.#ownHref = undefined;
    }
  }

  async #step(busy: Busy, run: () => Promise<void>): Promise<void> {
    this.busy = busy;
    try {
      await run();
    } catch {
      // `goto` が失敗した・取り消された。下の照合で、URL に合わせる。
    } finally {
      this.busy = "idle";
    }
    this.#sync();
  }

  /** ガードの段階が変わった（終わった）。その前の段階の理由の一行なら消す（選び直しの文は残す）。 */
  #expireReason(stage: string | null): void {
    if (this.#reasonStage === null || this.#reasonStage === stage) return;
    this.notice = null;
    this.#reasonStage = null;
  }

  /** ガードの理由の一行を出す。その段階が終わったら消す。 */
  #showReason(guard: SheetGuard): void {
    this.notice = guard.reason;
    this.#reasonStage = guard.stage;
  }

  #showConfirm(source: CloseSource, guard: SheetGuard, retry?: () => void): void {
    if (this.confirming !== null) return;
    this.#returnFocus ??= sheetFocus();
    this.#retry = retry;
    this.notice = null;
    this.#reasonStage = null;
    this.confirming = { source, guard };
  }

  #dismissConfirm(notice: string | null): void {
    if (this.confirming === null) return;
    this.confirming = null;
    this.#retry = undefined;
    this.#question = undefined;
    if (notice !== null) {
      this.notice = notice;
      this.#reasonStage = null;
    }
    const target = this.#returnFocus;
    this.#returnFocus = null;
    void afterTick(() => {
      // 元の位置のボタンが押せなくなった（確かめた操作の送信中など）ときは、シートの見出しへ。
      if (target?.isConnected === true && !target.matches(":disabled")) target.focus();
      else document.querySelector<HTMLElement>("dialog.sheet h2")?.focus();
    });
  }

  /** `replace`: 履歴を戻らず、置き換えで閉じる（進行中の文書の遷移を、履歴の移動で取り消さないため）。 */
  async #commitClose(replace = false): Promise<void> {
    const sheet = this.sheet;
    if (sheet === null) return;
    const url = withoutSheet(new URL(location.href), this.#options.kinds);
    if (!replace && page.state.sheetDoc === docId) {
      // 確定の後の戻る: 想定した戻り先に着いたときだけ、この印で閉じる。
      this.#pendingBack = {
        expected: url.href,
        timer: setTimeout(() => {
          this.#backTimedOut();
        }, BACK_TIMEOUT_MS),
      };
      history.back();
      return;
    }
    await this.#step("closing", async () => {
      await this.#own(url, { replace: true, state: {} });
      this.#finishClose();
    });
  }

  #backTimedOut(): void {
    if (this.#pendingBack === undefined || this.#destroyed) return;
    this.#pendingBack = undefined;
    if (this.sheet === null) return;
    // 遅れて来た popstate は、印なしのふつうの戻るとして扱う。
    void this.#step("closing", async () => {
      await this.#own(withoutSheet(new URL(location.href), this.#options.kinds), {
        replace: true,
        state: {},
      });
      this.#finishClose();
    });
  }

  #finishClose(): void {
    if (this.sheet === null) return;
    const opener = this.sheet.fromUrl ? null : this.#opener;
    this.sheet = null;
    this.confirming = null;
    this.notice = null;
    this.#reasonStage = null;
    this.#retry = undefined;
    this.#question = undefined;
    this.#returnFocus = null;
    this.#opener = null;
    this.#confirmed = false;
    this.#unhold();
    void afterTick(() => {
      if (opener?.isConnected === true) opener.focus();
      else focusPageHeading();
    });
  }

  async #drop(): Promise<void> {
    this.pageNotice = CANNOT_OPEN;
    await this.#step("closing", () =>
      this.#own(withoutSheet(new URL(location.href), this.#options.kinds), {
        replace: true,
        state: {},
      }),
    );
    this.#unhold();
  }

  // oxlint-disable-next-line eslint/complexity -- 3.2 の表の行を一か所で照合する
  #sync(availability?: Availability): void {
    if (this.busy !== "idle" || this.#destroyed) return;
    const url = new URL(location.href);
    if (url.pathname !== this.#options.path) return;
    const target = sheetFromUrl(url, this.#options.kinds);
    const current = this.sheet;
    const showing = current !== null && isOpenTarget(current, target);
    if (this.#settlePendingBack(url, target, showing)) return;
    if (showing) {
      this.#closeIfUnavailable(target, availability);
      return;
    }
    if (current !== null) {
      if (this.guarded) {
        // 拒否した戻る: 部品・焦点・処理を保ったまま、同じ URL を積み直してから確かめの窓を出す。
        void this.#restack(current);
        return;
      }
      this.#finishClose();
    }
    if (target === null) {
      // 開いているシートも開く対象も無い（読み込み中の対象を戻るで取り消したなど）。止めを外して見直す。
      this.#unhold();
      return;
    }
    this.#hold();
    if (target === "invalid") {
      void this.#drop();
      return;
    }
    const state = this.#availability(target, availability);
    if (state === "pending") return;
    if (state === "missing") {
      void this.#drop();
      return;
    }
    this.pageNotice = null;
    this.#opener = null;
    this.sheet = { ...target, fromUrl: true };
  }

  #availability(target: SheetTarget, given: Availability | undefined): Availability {
    return given ?? this.#options.available?.(target) ?? "ok";
  }

  /**
   * 開いている対象が使えなくなった（表示中の失効など。3.3 の「開けない」と同じ）。ガードが無ければ、ふつうの
   * 閉じ方（この文書で積んだ項目なら確定の後の戻る、そうでなければ置き換え）で閉じ、`sheet=` を外す。焦点・
   * body の固定・自動遷移の止めの片付けは、閉じる確定と同じ。ガード中のシートは、ここでは閉じない。
   */
  #closeIfUnavailable(target: SheetTarget | "invalid" | null, given?: Availability): void {
    if (target === null || target === "invalid" || this.guarded) return;
    if (this.#availability(target, given) !== "missing") return;
    // 先に始まった遷移を優先する（3.4: R1c の着地は止まらない）。アプリの中の遷移の途中は、その遷移が終わる
    // （ルートを離れれば、この制御ごと外れる）のを待ってから照合し直す。文書を離れる遷移（通知の着地の SW の
    // navigate・`location.assign`）が始まった後は、履歴を戻ると遷移が取り消されるので、時間に関係なく置き換えで
    // 閉じる（文書が残ったときも、シートと `sheet=` は外れる。この場合だけ、同じページの項目が一つ余る）。
    const now = performance.now();
    const waited = now - this.#navigationAt;
    if (this.#navigations > 0 && waited < NAVIGATION_WINDOW_MS) {
      // 待つのは、最後に始まった遷移から 10 秒まで（残りの時間だけ待ってから照合し直す）。
      setTimeout(() => {
        if (!this.#destroyed) this.#sync();
      }, NAVIGATION_WINDOW_MS - waited);
      return;
    }
    void this.#commitClose(this.#leaving);
  }

  /** アプリの中の遷移を、終わる（確定・取り消し・失敗）まで数える。終わったら照合し直す。 */
  async #track(complete: Promise<unknown>): Promise<void> {
    this.#navigations += 1;
    this.#navigationAt = performance.now();
    try {
      await complete;
    } catch {
      // 取り消された・失敗した遷移。元のページが残っているので、下で照合し直す。
    } finally {
      this.#navigations -= 1;
      if (!this.#destroyed) this.#sync();
    }
  }

  /** 確定の後の戻るの印を照合する。`true` なら、この照合はここで終わり。 */
  #settlePendingBack(url: URL, target: SheetTarget | "invalid" | null, showing: boolean): boolean {
    const pending = this.#pendingBack;
    if (pending === undefined) return false;
    // まだ戻りを待っている（URL は開いているシートのまま）。ほかの値の変化で呼ばれても、印は消さない。
    if (showing) return true;
    this.#pendingBack = undefined;
    clearTimeout(pending.timer);
    if (url.href === pending.expected && target === null) {
      this.#finishClose();
      return true;
    }
    // 別の行き先に着いた（連打で二つ戻ったなど）。印を消して、ふつうに扱う（ガードは確定の後で外れている）。
    return false;
  }

  async #restack(current: OpenSheet): Promise<void> {
    // 確かめの窓を出している間は、窓を出す前に覚えた位置をそのまま使う（窓の中のボタンで上書きしない）。窓を出さない
    // 積み直し（`hold`）の焦点は、窓の戻り先（`#returnFocus`）に残さない（次に開く窓の戻り先を変えない）。
    const focus = this.confirming === null ? sheetFocus() : null;
    // 戻るを押した時点の段階を写す（docs/ui-s5-plan.md 2.2 の「積み直しの最中の変化」）。積み直しの `await` の間に
    // 段階が進んだ・操作が終わった（ガードが外れた）・別の試行になったら、新しい段階の窓を選び直しなしで出さない。
    const pressed = this.guarded ? (this.#guard()?.stage ?? null) : null;
    await this.#step("restacking", () =>
      this.#own(withSheet(new URL(location.href), this.#options.kinds, current), {
        state: { sheetDoc: docId, sheetSeq: (sequence += 1) },
      }),
    );
    if (this.sheet === null) return;
    const guard = this.guarded ? this.#guard() : null;
    if (pressed !== null && guard?.stage !== pressed && this.confirming === null) {
      this.notice = STAGE_CHANGED;
      this.#reasonStage = null;
      void afterTick(() => {
        document.querySelector<HTMLElement>("dialog.sheet h2")?.focus();
      });
      return;
    }
    if (guard === null) return;
    if (guard.hold === true || guard.lock === true) {
      this.#showReason(guard);
      return;
    }
    if (focus !== null) this.#returnFocus = focus;
    this.#showConfirm("back", guard);
  }

  #beforeNavigate(navigation: BeforeNavigate): void {
    const { type, to, willUnload } = navigation;
    if (type === "goto" && this.#ownHref !== undefined && to?.url.href === this.#ownHref) return;
    if (type === "leave" || willUnload) {
      // 文書を離れる遷移は守らない（L100）。試験用のビルドだけ確かめる（L101）。ページの条件と、開いているシートの
      // ガードの `protectLeave` の論理和を、一度だけ確かめる。取り消したときは `#leaving` を立てない（3 章）。
      if (type === "leave" && shouldBlockLeave(this.#leaveWanted())) navigation.cancel();
      else this.#leaving = true;
      return;
    }
    void this.#track(navigation.complete);
    if (landingInProgress()) return;
    if (this.#allowNext) {
      this.#allowNext = false;
      return;
    }
    if (this.sheet === null || !this.guarded) return;
    navigation.cancel();
    if (this.busy !== "idle" || this.confirming !== null) return;
    const guard = this.#guard();
    if (guard === null || to === null) return;
    if (guard.hold === true || guard.lock === true) {
      // 短い送信の間・進行中の操作の間は確かめの窓を出さない。遷移は取り消したまま、理由の一行だけを出す（4.2）。
      this.#showReason(guard);
      return;
    }
    const destination = to.url;
    // 別のルートへ移るときは、離れる文（あれば）で確かめる（2.1 の G-send）。
    const shown =
      destination.pathname !== this.#options.path && guard.away !== undefined
        ? { ...guard, ...guard.away }
        : guard;
    const retry =
      navigation.type === "popstate"
        ? () => {
            history.go(navigation.delta);
          }
        : () => {
            void goto(destination);
          };
    this.#showConfirm("navigate", shown, retry);
  }

  /** 文書を離れる遷移を確かめたい（ページの条件、または開いているシートのガードの `protectLeave`）。 */
  #leaveWanted(): boolean {
    if (this.#options.leave?.() === true) return true;
    return this.sheet !== null && this.guarded && this.#guard()?.protectLeave === true;
  }
}

/** URL の対象が、開いているシートと同じ。 */
function isOpenTarget(current: OpenSheet, target: SheetTarget | "invalid" | null): boolean {
  return target !== null && target !== "invalid" && sameTarget(current, target);
}

/** 今の焦点が、シートの本体（確かめの窓の外）にあればその要素。 */
function sheetFocus(): HTMLElement | null {
  const active = document.activeElement;
  return active instanceof HTMLElement &&
    active.closest("dialog.sheet") !== null &&
    active.closest("dialog.confirm-window") === null
    ? active
    : null;
}

/** 描き直しのあとで焦点を動かす。 */
async function afterTick(run: () => void): Promise<void> {
  await tick();
  run();
}

/** URL から開いたシートを閉じたとき・開いたボタンが無くなったときは、ページの `h1` へ（2.2）。 */
function focusPageHeading(): void {
  const heading = document.querySelector<HTMLElement>("main h1") ?? document.querySelector("h1");
  if (heading === null) return;
  if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
  heading.focus();
}

/** ページの部品の初期化の中で呼ぶ（`beforeNavigate`・`$effect`・`onDestroy` を使う）。 */
export function createSheetController(options: SheetControllerOptions): SheetController {
  return new SheetController(options);
}

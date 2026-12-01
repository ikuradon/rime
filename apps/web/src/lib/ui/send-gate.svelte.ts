/**
 * 同じ対象への送信を、ブラウザの中で一回にする部品（PR #130 のレビュー t279 の F1。端末の失効・失効の取り消しで使い、
 * UI-S6 の権限の操作〔計画 #131 の指摘 1〕でも同じ形で使う）。
 *
 * ルートのインスタンスの中の `busy` だけでは、別のタブ・再読み込みの後の文書から、同じ対象へもう一度送れる。そこで:
 * - 送る間は、対象の鍵（アカウントと対象）の Web Lock を持つ（`ifAvailable`。取れなければ送らない）。ほかのタブ・
 *   ウィンドウの同じ鍵の送信と、同時には送らない。
 * - 送る間は、保存（localStorage）に印を置き、送信が終わったら（成否にかかわらず、この文書が結果を受け取ったら）
 *   消す。送っている文書が結果を受け取らずに消えた（再読み込み・タブを閉じた）ときは、印だけが残る。
 * - 印が残っている（前の送信の成否が分からない）とき、またはほかの文書が送っているのを見た後は、`reconcile`（一覧の
 *   読み直し）が成り立つまで送れない（`checking`）。読み直せなければ `unchecked` のまま（`recheck` でやり直す）。
 *   古い一覧のまま二度目を送らないため。
 *
 * 印と鍵には、秘密を入れない（アカウントと対象の識別子だけ。docs/ui-sheets.md 3.1 と同じ扱い）。Web Lock の無い
 * 環境（jsdom など）では、文書の外の排他をしない（今までの `busy` だけ）。
 */
import { untrack } from "svelte";

/**
 * - `idle`: 送れる。
 * - `sending`: この文書が送っている。
 * - `elsewhere`: ほかの文書（タブ・ウィンドウ）が同じ対象へ送っている。
 * - `checking`: 前の送信の結果を、一覧で確かめている。
 * - `unchecked`: 一覧を読めず、前の送信の結果をまだ確かめられていない。
 */
export type SendGateState = "idle" | "sending" | "elsewhere" | "checking" | "unchecked";

export interface SendGateOptions {
  /** 排他の鍵（アカウントと対象。例: `device:<account>:<device key>`）。`undefined` なら対象が無い。 */
  key: () => string | undefined;
  /** 前の送信の結果を確かめる（一覧を読み直す）。読めたら `true`。 */
  reconcile: () => Promise<boolean>;
  /** 試験用の差し替え。 */
  locks?: LockManager | undefined;
  storage?: Storage | undefined;
}

export type SendOutcome<T> = { sent: true; value: T } | { sent: false };

const PREFIX = "rime-send:";
/** ほかの文書が送っている間に見直す間隔（印を消さずに文書が消えたときにも気づく）。 */
const POLL_MS = 1000;

function storageOf(options: SendGateOptions): Storage | undefined {
  if (options.storage !== undefined) return options.storage;
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

// oxlint-disable-next-line eslint/max-classes-per-file -- the gate is one class
export class SendGate {
  state = $state<SendGateState>("idle");

  readonly #options: SendGateOptions;
  readonly #locks: LockManager | undefined;
  readonly #storage: Storage | undefined;
  #key: string | undefined;
  /** ほかの文書の送信を見た（終わったら、一覧を読み直してから送れるようにする）。 */
  #dirty = false;
  #sequence = 0;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: SendGateOptions) {
    this.#options = options;
    this.#locks = options.locks ?? globalThis.navigator?.locks;
    this.#storage = storageOf(options);
    $effect(() => {
      const key = options.key();
      untrack(() => {
        this.#key = key;
        this.#dirty = false;
        if (this.state !== "sending") this.state = "idle";
        void this.#check();
      });
    });
    $effect(() => {
      const changed = (event: StorageEvent): void => {
        const key = this.#key;
        if (key !== undefined && (event.key === null || event.key === PREFIX + key))
          void this.#check();
      };
      addEventListener("storage", changed);
      return () => {
        removeEventListener("storage", changed);
        this.#stopPolling();
      };
    });
  }

  /** 送れない（ほかの文書の送信中・前の送信の結果を確かめている・確かめられていない）。 */
  get blocked(): boolean {
    return this.state === "elsewhere" || this.state === "checking" || this.state === "unchecked";
  }

  /** 確かめ直す（`unchecked` の「もう一度確かめる」など）。 */
  recheck(): void {
    void this.#check();
  }

  /**
   * 対象の鍵を持って `run` を送る。ほかの文書が送っている・前の送信の印が残っているときは送らず、`{ sent: false }`。
   * `run` が投げたら、そのまま投げる（印は消す。この文書が結果を受け取ったので）。
   */
  async send<T>(run: () => Promise<T>): Promise<SendOutcome<T>> {
    const key = this.#key;
    const locks = this.#locks;
    if (key === undefined || locks === undefined) return { sent: true, value: await run() };
    let outcome: SendOutcome<T> = { sent: false };
    await locks.request(PREFIX + key, { ifAvailable: true }, async (lock) => {
      if (lock === null || this.#marked(key)) return;
      this.#mark(key);
      this.state = "sending";
      try {
        outcome = { sent: true, value: await run() };
      } finally {
        this.#unmark(key);
        if (this.state === "sending") this.state = "idle";
      }
    });
    if (!outcome.sent) void this.#check();
    return outcome;
  }

  // oxlint-disable-next-line eslint/complexity -- 状態の照合を一か所で行う
  async #check(): Promise<void> {
    const key = this.#key;
    const locks = this.#locks;
    if (key === undefined || locks === undefined || this.state === "sending") return;
    this.#sequence += 1;
    const sequence = this.#sequence;
    const current = (): boolean =>
      sequence === this.#sequence && this.#key === key && this.state !== "sending";
    if (await this.#held(key)) {
      if (!current()) return;
      this.#dirty = true;
      this.state = "elsewhere";
      this.#startPolling();
      return;
    }
    if (!current()) return;
    this.#stopPolling();
    if (!this.#dirty && !this.#marked(key)) {
      this.state = "idle";
      return;
    }
    this.state = "checking";
    let read = false;
    try {
      read = await this.#options.reconcile();
    } catch {
      read = false;
    }
    if (!current()) return;
    if (!read) {
      this.state = "unchecked";
      return;
    }
    // 読み直せた。送っている文書が無ければ（鍵が空いていれば）、残った印を消して送れるようにする。
    const cleared = await locks.request(PREFIX + key, { ifAvailable: true }, (lock) => {
      if (lock === null) return false;
      this.#unmark(key);
      return true;
    });
    if (!current()) return;
    if (!cleared) {
      void this.#check();
      return;
    }
    this.#dirty = false;
    this.state = "idle";
  }

  async #held(key: string): Promise<boolean> {
    const snapshot = await this.#locks?.query();
    return snapshot?.held?.some((lock) => lock.name === PREFIX + key) === true;
  }

  #marked(key: string): boolean {
    try {
      const stored = this.#storage?.getItem(PREFIX + key);
      return stored !== null && stored !== undefined;
    } catch {
      return false;
    }
  }

  #mark(key: string): void {
    try {
      this.#storage?.setItem(PREFIX + key, String(Date.now()));
    } catch {
      // 保存が使えない: 文書の外の再入場は確かめられないが、Web Lock の排他は効く。
    }
  }

  #unmark(key: string): void {
    try {
      this.#storage?.removeItem(PREFIX + key);
    } catch {
      // 同上。
    }
  }

  #startPolling(): void {
    this.#timer ??= setInterval(() => {
      void this.#check();
    }, POLL_MS);
  }

  #stopPolling(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
  }
}

/** 部品の初期化の中で呼ぶ（`$effect` を使う）。 */
export function createSendGate(options: SendGateOptions): SendGate {
  return new SendGate(options);
}

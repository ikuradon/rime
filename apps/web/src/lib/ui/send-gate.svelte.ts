/* oxlint-disable eslint/max-lines -- 共有の部品の約束（コメント）と、状態の照合を一か所に置く */
/**
 * 同じ対象への送信を、ブラウザの中で一回にする部品（PR #130 のレビュー t279 の F1、再レビュー t279-2 の F1a〜F1d）。
 * 端末の失効・失効の取り消しで使い、UI-S6 の権限の操作（計画 #131 の 2.3 の「外側の鍵」）でも同じ形で使う。
 *
 * ## 約束（保証すること）
 *
 * 1. **同時に一つ。** `send(run)` は、対象の鍵 `rime-send:<key>` の Web Lock を `ifAvailable` で取れたときだけ `run` を
 *    呼ぶ。同じブラウザのほかの文書（タブ・ウィンドウ・再読み込みの後の文書）の同じ鍵の `run` と重ならない。
 * 2. **成否が分からないまま送り直さない。** `run` の前に、保存（localStorage）に印 `rime-send:<key>` を書き、書けた
 *    ときだけ送る。印は、この文書が**確定した結果**（`run` が返った、または `definite(cause)` が真の例外）を受け取った
 *    ときだけ消す。応答が分からない例外（既定ではすべての例外）と、結果を受け取らずに文書が終わったときは、印が残る。
 *    印が残る対象は、その印を読んだ後に始めた一覧の照合（`reconcile`）が成り立つまで送らない。照合した印と同じ印だけを
 *    消す（別の送信が作った印は消さない）。消せなければ、同じ鍵の下で「確認済み」に書き換える。
 * 3. **古い一覧のまま送らない。** 送信が終わるたびに、完了の記録 `rime-send-done:<key>`（完了ごとのランダムな識別子
 *    `{ id, at }`）を鍵の下で保存に書く。`send` は、この文書が**その識別子を読んだ後に始めた**照合が成り立っていないと
 *    送らない（照合の記憶は、照合の前に読んだ識別子。文書ごとで、シートを閉じても残る）。時刻は比べないので、同じ
 *    ミリ秒の二つの完了も区別し、未来の時刻の記録でも待たない。時刻だけの旧い記録は、最初の照合で覆う（直し 4）。
 *    この識別子は、L113 の「完了の世代」の第一歩（世代は、識別子の代わりに鍵の下で進める数にする）。ほかの文書が
 *    送っているのを見た対象も、その後に照合するまで送らない。
 * 4. **読めない・書けないときは止める。** 印や時刻を読めない（`unreadable`）・書けない・消せない（`unwritable`）とき、
 *    印が無いとはみなさず、その対象は送らない。Web Lock か保存が無い環境（`unavailable`）では、直接送らずに
 *    `{ sent: false, reason: "unavailable" }` を返す。どれも `recheck()`（画面の「確かめる」）で、保存と一覧を確かめ直す
 *    （書けなかった後は、実際に要る操作をやり直し、印の削除か「確認済み」の書き込みのどちらかが通れば戻す）。
 * 5. 状態（`state`）は画面の表示に使える: `idle`（送れる）・`sending`（この文書が送っている）・`elsewhere`・`checking`・
 *    `unchecked`（一覧を読めなかった）・`unreadable`・`unwritable`・`unavailable`。`blocked` は `idle`・`sending` 以外。
 *
 * ## 保証しないこと
 *
 * - サーバでの一回性。消えた文書の要求や、応答の分からない要求が、照合の後にサーバで遅れて効くことはありうる
 *   （照合は、その時点の一覧で確かめたことだけ）。サーバ側の冪等・条件つきの更新に頼る。
 * - 照合の中身。`reconcile` が「一覧を読み直せた」と返したことを信じる。結果を一覧でどう解釈するか（記録されたか）は
 *   呼び出し元が決める（UI-S6 は、`successorOf`・`head` の照合で印を外す自分の印を別に持つ。2.3 の 3）。
 * - ほかの端末・ほかのブラウザとの排他、ブラウザが保存を消したあとの記憶。
 * - 完了の記録を書けなかったときに、それを見ていないほかの文書が古い一覧のまま送ること、鍵の問い合わせと保存の
 *   読み取りの間に始まった送信の印を、その送信の途中に始めた照合で消すこと（狭い競合）。どちらも main の
 *   ルートの中の `busy` だけの排他より悪くはなく、L113 で完了の世代に直す。
 * - （直し 3 までの「時計の変更」は、直し 4 で照合の要否を識別子で比べるようにしたので、この経路では起きない。）
 *
 * 印と完了の記録と鍵には、秘密を入れない（アカウントと対象の識別子だけ。docs/ui-sheets.md 3.1 と同じ扱い）。
 */
import { untrack } from "svelte";

export type SendGateState =
  | "idle"
  | "sending"
  | "elsewhere"
  | "checking"
  | "unchecked"
  | "unreadable"
  | "unwritable"
  | "unavailable";

export interface SendGateOptions {
  /** 排他の鍵（アカウントと対象。例: `device:<account>:<device key>`）。`undefined` なら対象が無い（送らない）。 */
  key: () => string | undefined;
  /** 一覧を読み直す（前の送信の結果を確かめる）。読めたら `true`。 */
  reconcile: () => Promise<boolean>;
  /**
   * `run` が投げた例外が、成否の確定した結果か（サーバが受け付けずに答えた、送る前に失敗した）。既定は、どの例外も
   * 応答が分からない（印を残し、照合へ進む）。
   */
  definite?: (cause: unknown) => boolean;
  /** 試験用の差し替え。`null` は「無い」。`undefined` なら `navigator.locks`・`localStorage`。 */
  locks?: LockManager | null;
  storage?: Storage | null;
  /** 試験用: 文書ごとの照合の記憶（既定は、この文書のモジュールの表）。 */
  memory?: Map<string, string>;
}

export type SendOutcome<T> =
  | { sent: true; value: T }
  | { sent: false; reason: "busy" | "unconfirmed" | "storage" | "unavailable" };

const PREFIX = "rime-send:";
const DONE = "rime-send-done:";
/** ほかの文書が送っている間に見直す間隔（印を消さずに文書が消えたときにも気づく）。 */
const POLL_MS = 1000;
/** ほかの文書の送信を見た（その後に照合するまで送らない）。 */
const OBSERVED = "\u0000observed";

/**
 * この文書の照合の記憶: 鍵ごとに、成り立った照合が覆う完了の識別子（照合の前に読んだ `rime-send-done:<key>` の
 * 識別子。直し 4）。保存の完了の識別子がこれと違えば、まだ照合していない完了がある。シートを閉じても残る。
 */
const documentMemory = new Map<string, string>();
/** 完了の記録が無い（照合の前に読んだとき、まだ一度も完了していなかった）。 */
const NO_COMPLETION = "\u0000none";

interface Marker {
  id: string;
  /** 送信を始めた時刻。 */
  at: number;
  state: "sending" | "unknown" | "confirmed";
}

/** 完了の識別子（`{ id, at }` の `id`。時刻だけの旧い記録は、その文字列を識別子として読む）。 */
type Reading = { ok: true; marker: Marker | null; done: string | undefined } | { ok: false };

function parseMarker(raw: string): Marker {
  try {
    const value: unknown = JSON.parse(raw);
    if (
      typeof value === "object" &&
      value !== null &&
      "id" in value &&
      typeof value.id === "string" &&
      "at" in value &&
      typeof value.at === "number" &&
      "state" in value &&
      (value.state === "sending" || value.state === "unknown" || value.state === "confirmed")
    )
      return { id: value.id, at: value.at, state: value.state };
  } catch {
    // 下で、分からない印として扱う。
  }
  // 形の分からない印は、成否が分からない印として扱う（消すときは、同じ文字列かを比べる）。
  return { id: raw, at: 0, state: "unknown" };
}

/** 完了の記録の識別子。`{ id, at }` の `id`、時刻だけの旧い記録・形の分からない記録は、その文字列（最初の照合で覆う）。 */
function completionId(raw: string): string {
  try {
    const value: unknown = JSON.parse(raw);
    if (
      typeof value === "object" &&
      value !== null &&
      "id" in value &&
      typeof value.id === "string"
    )
      return value.id;
  } catch {
    // 下で、旧い記録として扱う。
  }
  return raw;
}

function resolveLocks(options: SendGateOptions): LockManager | undefined {
  if (options.locks === null) return undefined;
  return options.locks ?? globalThis.navigator?.locks;
}

function resolveStorage(options: SendGateOptions): Storage | undefined {
  if (options.storage === null) return undefined;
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
  readonly #memory: Map<string, string>;
  #key: string | undefined;
  /** 保存に書けなかった。「確かめる」（`recheck`）で実際に要る操作をやり直すまで `unwritable` のまま。 */
  #writeFailed = false;
  #sequence = 0;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: SendGateOptions) {
    this.#options = options;
    this.#locks = resolveLocks(options);
    this.#storage = resolveStorage(options);
    this.#memory = options.memory ?? documentMemory;
    $effect(() => {
      const key = options.key();
      untrack(() => {
        this.#key = key;
        if (this.state !== "sending") this.state = this.#preview(key);
        void this.#check();
      });
    });
    $effect(() => {
      const changed = (event: StorageEvent): void => {
        const key = this.#key;
        if (
          key !== undefined &&
          (event.key === null || event.key === PREFIX + key || event.key === DONE + key)
        )
          void this.#check();
      };
      addEventListener("storage", changed);
      return () => {
        removeEventListener("storage", changed);
        this.#stopPolling();
      };
    });
  }

  /** 送れない（ほかの文書の送信中・照合の前・照合できない・保存の障害・使えない環境）。 */
  get blocked(): boolean {
    return this.state !== "idle" && this.state !== "sending";
  }

  /**
   * 確かめ直す（画面の「確かめる」「もう一度確かめる」）。保存を読み直し、要るなら一覧を照合する。書けなかった
   * （`unwritable`）後も、試しの書き込みを前提にせず、実際に要る操作（印の片付け・送る前の印）をやり直す（直し 3、
   * 再レビュー t279-3 の F1c-2）。
   */
  recheck(): void {
    this.#writeFailed = false;
    void this.#check();
  }

  /**
   * 対象の鍵を持って `run` を送る（約束の 1〜4）。送らなかったときは `{ sent: false, reason }`。`run` が投げたら、
   * 印と時刻を残した上で、そのまま投げる。
   */
  async send<T>(run: () => Promise<T>): Promise<SendOutcome<T>> {
    const key = this.#key;
    const locks = this.#locks;
    if (key === undefined || locks === undefined || this.#storage === undefined)
      return { sent: false, reason: "unavailable" };
    let outcome: SendOutcome<T> = { sent: false, reason: "busy" };
    try {
      await locks.request(PREFIX + key, { ifAvailable: true }, async (lock) => {
        if (lock === null) return;
        outcome = await this.#sendHolding(key, run);
      });
    } finally {
      void this.#check();
    }
    return outcome;
  }

  // oxlint-disable-next-line eslint/complexity -- 送る前の照合と、結果ごとの印の扱いを一か所に置く
  async #sendHolding<T>(key: string, run: () => Promise<T>): Promise<SendOutcome<T>> {
    if (this.#writeFailed) return { sent: false, reason: "storage" };
    const reading = this.#read(key);
    if (!reading.ok) {
      this.state = "unreadable";
      return { sent: false, reason: "storage" };
    }
    if (this.#need(key, reading) !== "ok") return { sent: false, reason: "unconfirmed" };
    const marker: Marker = { id: crypto.randomUUID(), at: Date.now(), state: "sending" };
    if (!this.#write(PREFIX + key, JSON.stringify(marker))) {
      this.#writeFailed = true;
      this.state = "unwritable";
      return { sent: false, reason: "storage" };
    }
    this.state = "sending";
    let result: { ok: true; value: T } | { ok: false; cause: unknown };
    try {
      result = { ok: true, value: await run() };
    } catch (cause) {
      result = { ok: false, cause };
    }
    const definite = result.ok || (this.#options.definite?.(result.cause) ?? false);
    // 終わった時刻を残す（ほかの文書は、この時刻より後に始めた照合まで送らない）。書けなければ印も残す。
    // 完了ごとにランダムな識別子を書く（同じミリ秒の二つの完了も区別する。直し 4。L113 の「完了の世代」の第一歩）。
    const recorded = this.#write(
      DONE + key,
      JSON.stringify({ id: crypto.randomUUID(), at: Date.now() }),
    );
    let kept = true;
    if (recorded && definite) kept = !this.#settle(key, marker.id);
    else if (recorded) this.#write(PREFIX + key, JSON.stringify({ ...marker, state: "unknown" }));
    // 送った後は、この文書も照合してから送る（`checking`。下の `send` の終わりで確かめ直す）。
    if (!recorded || (definite && kept)) {
      this.#writeFailed = true;
      this.state = "unwritable";
    } else {
      this.state = "checking";
    }
    if (!result.ok) throw result.cause;
    return { sent: true, value: result.value };
  }

  /** 印 `id` を消す（消せなければ「確認済み」に書き換える）。今の印が別のものなら触らない。できたら `true`。 */
  #settle(key: string, id: string): boolean {
    const reading = this.#read(key);
    if (!reading.ok) return false;
    if (reading.marker === null || reading.marker.state === "confirmed") return true;
    if (reading.marker.id !== id) return true;
    if (this.#remove(PREFIX + key)) return true;
    return this.#write(PREFIX + key, JSON.stringify({ ...reading.marker, state: "confirmed" }));
  }

  /** 照合が要るか。`marker`: 成否の分からない印がある。`stale`: この文書の照合が、最後の送信より前。 */
  #need(key: string, reading: Extract<Reading, { ok: true }>): "ok" | "marker" | "stale" {
    if (reading.marker !== null && reading.marker.state !== "confirmed") return "marker";
    const verified = this.#memory.get(key);
    if (verified === OBSERVED) return "stale";
    if (reading.done !== undefined && reading.done !== verified) return "stale";
    return "ok";
  }

  // oxlint-disable-next-line eslint/complexity -- 状態の照合を一か所で行う
  async #check(): Promise<void> {
    const key = this.#key;
    const locks = this.#locks;
    if (key === undefined || this.state === "sending") return;
    if (locks === undefined || this.#storage === undefined) {
      this.state = "unavailable";
      return;
    }
    this.#sequence += 1;
    const sequence = this.#sequence;
    const current = (): boolean =>
      sequence === this.#sequence && this.#key === key && this.state !== "sending";
    if (await this.#held(key)) {
      if (!current()) return;
      this.#memory.set(key, OBSERVED);
      this.state = "elsewhere";
      this.#startPolling();
      return;
    }
    if (!current()) return;
    this.#stopPolling();
    // 書けなかった後は、「確かめる」（`recheck`）までは `unwritable` のまま（自動の確かめ直しでは外さない）。
    if (this.#writeFailed) {
      this.state = "unwritable";
      return;
    }
    const reading = this.#read(key);
    if (!reading.ok) {
      this.state = "unreadable";
      return;
    }
    if (this.#need(key, reading) === "ok") {
      this.state = "idle";
      return;
    }
    await this.#reconcile(key, reading, current);
  }

  /** 一覧を照合する（`checking`）。成り立ったら、記憶と印の片付けへ。 */
  async #reconcile(
    key: string,
    reading: Extract<Reading, { ok: true }>,
    current: () => boolean,
  ): Promise<void> {
    // 照合は、保存を読んだ（`reading`）後に始める。読んだ印・終わりの時刻は、この照合が覆う（時刻で待たない。
    // 直し 3、再レビュー t279-3 の F1b-2: 未来の時刻の記録でも、照合が成り立てば続けられる）。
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
    await this.#afterReconcile(key, reading, current);
  }

  /** 照合が成り立った: 記憶し、照合の前に読んだ印だけを、同じ印なら消す。それから状態を確かめ直す。 */
  async #afterReconcile(
    key: string,
    before: Extract<Reading, { ok: true }>,
    current: () => boolean,
  ): Promise<void> {
    const marker = before.marker;
    const covered = marker !== null && marker.state !== "confirmed";
    if (covered) {
      const result = await this.#locks?.request(PREFIX + key, { ifAvailable: true }, (lock) =>
        lock === null ? "busy" : this.#settle(key, marker.id) ? "settled" : "failed",
      );
      if (!current()) return;
      if (result === "failed") {
        this.#writeFailed = true;
        this.state = "unwritable";
        return;
      }
    }
    // 照合を記憶する（ほかの文書の送信を見た印 OBSERVED も、ここで外れる）。覆うのは、照合の前に読んだ完了の識別子
    // だけ（時刻は比べない。未来の時刻の旧い記録も、照合の前に読んだものは覆う）。照合の後に記録された完了は、識別子
    // が違うので、もう一度照合を求める（直し 4）。
    this.#memory.set(key, before.done ?? NO_COMPLETION);
    void this.#check();
  }

  /** 鍵を問い合わせる前に、保存だけで分かる今の状態（開いた直後に、送れると見せすぎない）。 */
  #preview(key: string | undefined): SendGateState {
    if (key === undefined) return "idle";
    if (this.#locks === undefined || this.#storage === undefined) return "unavailable";
    if (this.#writeFailed) return "unwritable";
    const reading = this.#read(key);
    if (!reading.ok) return "unreadable";
    return this.#need(key, reading) === "ok" ? "idle" : "checking";
  }

  async #held(key: string): Promise<boolean> {
    const snapshot = await this.#locks?.query();
    return snapshot?.held?.some((lock) => lock.name === PREFIX + key) === true;
  }

  #read(key: string): Reading {
    const storage = this.#storage;
    if (storage === undefined) return { ok: false };
    try {
      const raw = storage.getItem(PREFIX + key);
      const done = storage.getItem(DONE + key);
      return {
        ok: true,
        marker: raw === null ? null : parseMarker(raw),
        done: done === null ? undefined : completionId(done),
      };
    } catch {
      return { ok: false };
    }
  }

  #write(name: string, value: string): boolean {
    try {
      this.#storage?.setItem(name, value);
      return this.#storage !== undefined;
    } catch {
      return false;
    }
  }

  #remove(name: string): boolean {
    try {
      this.#storage?.removeItem(name);
      return this.#storage !== undefined;
    } catch {
      return false;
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

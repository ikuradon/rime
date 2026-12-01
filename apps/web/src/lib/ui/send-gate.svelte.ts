/* oxlint-disable eslint/max-lines -- 鍵の取得から一覧と保存の照合までを一か所に置く */
/**
 * 端末の失効・取り消しを同じ対象ごとに直列化する（UI-S4 #130、main の 2f0390f）。
 * UI-S6 の権限の門でも外側の鍵と保存の契約を共有する（計画 #131、main の f2a330c）。
 * docs/send-once.md §1 を参照。
 */
import { untrack } from "svelte";
import {
  COMPLETION_PREFIX,
  localSendGateStore,
  SEND_PREFIX,
  type SendGateStore,
  type SendMarker,
  type SendSnapshot,
} from "./send-gate-store.ts";

export type SendGateState =
  | "idle"
  | "sending"
  | "same-document"
  | "elsewhere"
  | "checking"
  | "unchecked"
  | "unreadable"
  | "unwritable"
  | "unsupported"
  | "unavailable";

type Evidence = Pick<SendSnapshot, "generation" | "markerRevision"> & { list: object | undefined };
type Memory = Map<string, Evidence | "observed">;

export interface SendGateOptions {
  /** アカウントと対象の完全な鍵。表示中の対象がなければ undefined。 */
  key: () => string | undefined;
  /** 検証した一覧を返す。list を省略する呼び出し元は true も返せる。 */
  reconcile: () => Promise<object | boolean | undefined>;
  /** 一覧が後から差し替わる画面では、実際に表示している一覧を返す。 */
  list?: () => object | undefined;
  /** サーバの確定した拒否など。既定では例外の成否は分からない。 */
  definite?: (cause: unknown) => boolean;
  store?: SendGateStore;
  /** 試験用。null は利用不可。既定は navigator.locks と localStorage。 */
  locks?: LockManager | null;
  storage?: Storage | null;
  memory?: Memory;
}

export type SendOutcome<T> =
  | { sent: true; value: T }
  | { sent: false; reason: "busy" | "unconfirmed" | "storage" | "unavailable" };

const POLL_MS = 1000;
// 照合済みの世代と、取得できない鍵を見た記憶は、シートを閉じても文書内に残す。
const documentMemory: Memory = new Map();
const sendingByDocument = new WeakMap<Memory, Set<string>>();

function resolveStore(options: SendGateOptions): SendGateStore | undefined {
  if (options.store !== undefined) return options.store;
  if (options.storage === null) return undefined;
  try {
    const storage = options.storage ?? globalThis.localStorage;
    return storage === undefined ? undefined : localSendGateStore(storage);
  } catch {
    return undefined;
  }
}

function newMarker(state: SendMarker["state"]): SendMarker {
  return { v: 1, id: crypto.randomUUID(), at: Date.now(), state, generation: crypto.randomUUID() };
}

function markerSettled(snapshot: SendSnapshot): boolean {
  const marker = snapshot.marker;
  return (
    marker === null ||
    (marker.state === "confirmed" &&
      "generation" in marker &&
      marker.generation === snapshot.generation)
  );
}

function needsSettlement(snapshot: SendSnapshot): boolean {
  return snapshot.legacyCompletion !== null || !markerSettled(snapshot);
}

export class SendGate {
  state = $state<SendGateState>("idle");
  /** 照合後は操作の確かめを開き直す。 */
  revision = $state(0);

  readonly #options: SendGateOptions;
  readonly #locks: LockManager | undefined;
  readonly #store: SendGateStore | undefined;
  readonly #memory: Memory;
  readonly #documentSending: Set<string>;
  readonly #writeFailures = new Set<string>();
  #key: string | undefined;
  #sending = false;
  #disposed = false;
  #sequence = 0;
  #reconciling: number | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(options: SendGateOptions) {
    this.#options = options;
    this.#locks =
      options.locks === null ? undefined : (options.locks ?? globalThis.navigator?.locks);
    this.#store = resolveStore(options);
    this.#memory = options.memory ?? documentMemory;
    this.#documentSending = sendingByDocument.get(this.#memory) ?? new Set();
    sendingByDocument.set(this.#memory, this.#documentSending);
    $effect(() => {
      const key = options.key();
      untrack(() => {
        if (this.#key === key) return;
        this.#sequence += 1;
        this.#stopPolling();
        this.#key = key;
        if (!this.#sending) this.state = key === undefined ? "idle" : "checking";
        // 呼び出し元の初期化を終えてから照合する。
        queueMicrotask(() => void this.#check());
      });
    });
    $effect(() => {
      const list = options.list?.();
      if (this.state !== "idle") return;
      untrack(() => {
        this.#checkListChange(list);
      });
    });
    $effect(() => {
      const changed = (event: StorageEvent): void => {
        const key = this.#key;
        if (
          key !== undefined &&
          (event.key === null ||
            event.key === SEND_PREFIX + key ||
            event.key === COMPLETION_PREFIX + key)
        )
          void this.#check();
      };
      addEventListener("storage", changed);
      return () => {
        this.#disposed = true;
        removeEventListener("storage", changed);
        this.#stopPolling();
      };
    });
  }

  get blocked(): boolean {
    return this.state !== "idle" && this.state !== "sending";
  }

  /** 保存を確かめ直す。事前の印の書き込みは次の送信で再試行する。 */
  recheck(): void {
    if (this.#key !== undefined) this.#writeFailures.delete(this.#key);
    void this.#check();
  }

  async send<T>(
    run: () => Promise<T>,
    stillSelected: () => boolean = () => true,
  ): Promise<SendOutcome<T>> {
    const { key, locks, store } = { key: this.#key, locks: this.#locks, store: this.#store };
    if (key === undefined || locks === undefined || store === undefined || this.#disposed)
      return { sent: false, reason: "unavailable" };
    try {
      return await locks.request(SEND_PREFIX + key, { ifAvailable: true }, (lock) => {
        if (lock === null) return { sent: false, reason: "busy" };
        return this.#sendHolding(key, store, run, stillSelected);
      });
    } finally {
      void this.#check();
    }
  }

  // oxlint-disable-next-line eslint/complexity -- 送信の条件と結果ごとの保存を同じ鍵の下で扱う
  async #sendHolding<T>(
    key: string,
    store: SendGateStore,
    run: () => Promise<T>,
    stillSelected: () => boolean,
  ): Promise<SendOutcome<T>> {
    if (this.#writeFailures.has(key)) return { sent: false, reason: "storage" };
    const snapshot = await store.snapshot(key);
    if (snapshot.kind === "unsupported") return { sent: false, reason: "unavailable" };
    if (snapshot.kind === "unreadable") return { sent: false, reason: "storage" };
    if (!this.#isSelected(key) || !stillSelected()) return { sent: false, reason: "unconfirmed" };
    if (this.#needsReconciliation(key, snapshot)) {
      if (!this.#isListRefresh(key, snapshot)) this.state = "checking";
      return { sent: false, reason: "unconfirmed" };
    }

    const marker = newMarker("sending");
    if (!(await store.saveMarker(key, marker))) {
      this.#writeFailed(key);
      return { sent: false, reason: "storage" };
    }
    this.#memory.set(key, "observed");
    this.#documentSending.add(key);
    this.#sending = true;
    this.state = "sending";
    try {
      // 保存が非同期なら、その間にも対象が入れ替わり得る。印は照合で回収できる。
      if (!this.#isSelected(key) || !stillSelected()) return { sent: false, reason: "unconfirmed" };
      let result: { ok: true; value: T } | { ok: false; cause: unknown };
      try {
        result = { ok: true, value: await run() };
      } catch (cause) {
        result = { ok: false, cause };
      }
      const definite = result.ok || (this.#options.definite?.(result.cause) ?? false);
      // 次に送れるのは、照合前に読んだ完了世代が送信時にも一致するとき。世代を保存するまでは区間の印を保つ。
      if (!(await store.publish(key, marker.generation, marker, definite))) this.#writeFailed(key);
      if (!result.ok) throw result.cause;
      return { sent: true, value: result.value };
    } finally {
      this.#documentSending.delete(key);
      this.#sending = false;
      this.state = this.#key === undefined ? "idle" : "checking";
    }
  }

  #isSelected(key: string): boolean {
    return !this.#disposed && this.#key === key && this.#options.key() === key;
  }

  #checkListChange(list: object | undefined): void {
    // 自分の照合が更新した一覧は、取得後の鍵の中で照合する。
    if (this.#key === undefined || this.#reconciling === this.#sequence) return;
    const evidence = this.#memory.get(this.#key);
    if (evidence !== undefined && evidence !== "observed" && evidence.list !== list)
      void this.#check();
  }

  #needsReconciliation(key: string, snapshot: SendSnapshot): boolean {
    if (needsSettlement(snapshot)) return true;
    const evidence = this.#memory.get(key);
    if (evidence === undefined) return snapshot.generation !== null;
    if (evidence === "observed") return true;
    return evidence.generation !== snapshot.generation || evidence.list !== this.#options.list?.();
  }

  #isListRefresh(key: string, snapshot: SendSnapshot): boolean {
    const evidence = this.#memory.get(key);
    return (
      this.state === "idle" &&
      evidence !== undefined &&
      evidence !== "observed" &&
      evidence.generation === snapshot.generation &&
      evidence.markerRevision === snapshot.markerRevision &&
      !needsSettlement(snapshot)
    );
  }

  async #check(): Promise<void> {
    const { key, locks, store } = { key: this.#key, locks: this.#locks, store: this.#store };
    if (key === undefined || !this.#isSelected(key) || this.#sending) return;
    if (locks === undefined || store === undefined) {
      this.state = "unavailable";
      return;
    }
    const sequence = ++this.#sequence;
    const current = (): boolean =>
      sequence === this.#sequence && this.#isSelected(key) && !this.#sending;
    const before = await locks.request(
      SEND_PREFIX + key,
      { ifAvailable: true, mode: "shared" },
      (lock) => (lock === null || !current() ? null : store.snapshot(key)),
    );
    if (!current()) return;
    if (before === null) {
      this.#waitForLock(key);
      return;
    }
    this.#stopPolling();
    if (before.kind !== "ready") {
      this.state = before.kind;
    } else if (this.#writeFailures.has(key)) {
      this.state = "unwritable";
    } else if (this.#needsReconciliation(key, before)) {
      this.#reconciling = sequence;
      try {
        await this.#reconcile(key, locks, store, before, current, this.#isListRefresh(key, before));
      } finally {
        if (this.#reconciling === sequence) this.#reconciling = undefined;
      }
    } else {
      this.state = "idle";
    }
  }

  async #reconcile(
    key: string,
    locks: LockManager,
    store: SendGateStore,
    before: SendSnapshot,
    current: () => boolean,
    background: boolean,
  ): Promise<void> {
    if (!background) this.state = "checking";
    let list: object | boolean | undefined;
    try {
      list = await this.#options.reconcile();
    } catch {
      list = false;
    }
    if (!current()) return;
    if (
      list === false ||
      list === undefined ||
      (list === true && this.#options.list !== undefined)
    ) {
      if (!background) this.state = "unchecked";
      return;
    }
    const evidence = list === true || this.#options.list === undefined ? undefined : list;
    const writes = needsSettlement(before);
    const settled = await locks.request(
      SEND_PREFIX + key,
      { ifAvailable: true, mode: writes ? "exclusive" : "shared" },
      (lock) =>
        lock === null
          ? "busy"
          : this.#finishReconciliation(key, store, before, current, evidence, background),
    );
    if (!current()) return;
    if (settled === "busy") {
      // 排他での片付けは、別の読み取りと重なることもある。
      if (writes) this.#startPolling();
      else this.#waitForLock(key);
    } else if (settled === "failed") this.#writeFailed(key);
    else if (settled === "settled" && this.#options.list?.() === evidence) this.state = "idle";
    else void this.#check();
  }

  async #finishReconciliation(
    key: string,
    store: SendGateStore,
    before: SendSnapshot,
    current: () => boolean,
    list: object | undefined,
    background: boolean,
  ): Promise<"changed" | "failed" | "settled"> {
    if (!current()) return "changed";
    const after = await store.snapshot(key);
    if (
      !current() ||
      this.#options.list?.() !== list ||
      after.kind !== "ready" ||
      after.generation !== before.generation ||
      after.legacyCompletion !== before.legacyCompletion ||
      after.markerRevision !== before.markerRevision
    )
      return "changed";
    const settled = needsSettlement(after) ? await this.#settle(key, store, after, current) : after;
    if (!current()) return "changed";
    if (settled === undefined) return "failed";
    this.#memory.set(key, {
      generation: settled.generation,
      markerRevision: settled.markerRevision,
      list,
    });
    if (!background) this.revision += 1;
    return "settled";
  }

  async #settle(
    key: string,
    store: SendGateStore,
    before: SendSnapshot,
    current: () => boolean,
  ): Promise<SendSnapshot | undefined> {
    const saved = before.marker;
    let marker: SendMarker | null = null;
    if (saved !== null && "generation" in saved) {
      marker = saved;
    } else if (saved !== null) {
      marker = newMarker("unknown");
      if (!(await store.saveMarker(key, marker))) return undefined;
      if (!current()) return undefined;
    }
    const generation = marker?.generation ?? crypto.randomUUID();
    if (!(await store.publish(key, generation, marker, true))) return undefined;
    const settled = await store.snapshot(key);
    if (settled.kind === "ready" && settled.generation === generation && !needsSettlement(settled))
      return settled;
    return undefined;
  }

  #writeFailed(key: string): void {
    this.#writeFailures.add(key);
    if (this.#key === key) this.state = "unwritable";
  }

  #waitForLock(key: string): void {
    this.#memory.set(key, "observed");
    this.state = this.#documentSending.has(key) ? "same-document" : "elsewhere";
    this.#startPolling();
  }

  #startPolling(): void {
    this.#timer ??= setInterval(() => void this.#check(), POLL_MS);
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

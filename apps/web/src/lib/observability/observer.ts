// 観測の本体（SDK を使わない部分）。記録を許可リストに通し、頻度を制限し、Sink へ渡す。
// Sink の準備（実行時の設定の取得と SDK の読み込み）が終わるまでは少数だけためる。
// 無効（Sink が null）なら何も保持せず何も送らない。送信中の例外は呼び出し側へ出さない。
import { DEFAULT_LIMITS, RateLimiter, type Limits } from "./limiter.ts";
import { ERROR_EVENTS, type Context, type EventName } from "./schema.ts";
import { errorCode, errorType, makeRecord, whereOf, type ObsRecord } from "./validate.ts";
import type { Sink } from "./sink.ts";

const QUEUE_MAX = 32;
const FLUSH_MS = 3000;
const STACK_MAX = 8192;

export interface ObserverOptions {
  readonly context: Context;
  /** 実行時の設定を見て Sink を作る。無効なら null。 */
  readonly load: () => Promise<Sink | null>;
  readonly now?: () => number;
  readonly limits?: Limits;
}

/**
 * 例外のスタック。例外のメッセージが複数行にまたがってスタックの行に似せた文字列を含んでも、
 * フレームとして読まれないように、メッセージの文字列をあらかじめ取り除く。
 */
export function stackOf(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const stack = "stack" in error ? error.stack : undefined;
  if (typeof stack !== "string") return undefined;
  const message = "message" in error ? error.message : undefined;
  const plain =
    typeof message === "string" && message !== "" ? stack.split(message).join("") : stack;
  return plain.slice(0, STACK_MAX);
}

export class Observer {
  private sink: Sink | null | undefined;
  private queue: ObsRecord[] = [];
  private dropped = 0;
  private readonly limiter: RateLimiter;
  /** Sink の準備が終わったら、有効かどうか。 */
  readonly ready: Promise<boolean>;

  constructor(private readonly options: ObserverOptions) {
    this.limiter = new RateLimiter(options.now ?? Date.now, options.limits ?? DEFAULT_LIMITS);
    this.ready = options.load().then(
      (sink) => {
        this.sink = sink;
        const queued = this.queue;
        this.queue = [];
        if (sink !== null) for (const entry of queued) this.send(sink, entry);
        return sink !== null;
      },
      () => {
        this.sink = null;
        this.queue = [];
        return false;
      },
    );
  }

  /** 無効と分かっている（実行時の設定が無効）か。準備中は false。 */
  get disabled(): boolean {
    return this.sink === null;
  }

  emit(name: EventName, fields: Readonly<Record<string, unknown>> = {}): void {
    try {
      this.submit(name, fields);
    } catch {
      // 観測の失敗でアプリの処理を止めない。
    }
  }

  /** 例外。メッセージ・値は読まず、型（許可リスト）・コード（許可リスト）・場所・スタックの位置だけ。 */
  error(where: string, error: unknown): void {
    try {
      const name: EventName = this.options.context === "sw" ? "sw.error" : "page.error";
      const place = whereOf(where);
      const type = errorType(error);
      const code = errorCode(error);
      this.submit(
        name,
        { where: place, error_type: type, ...(code === undefined ? {} : { code }) },
        {
          where: place,
          stack: stackOf(error),
        },
      );
    } catch {
      // 同上。
    }
  }

  /** 送信中のものを待つ。準備に時間がかかるときも上限で諦める。 */
  async flush(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<false>((resolve) => {
      timer = setTimeout(() => {
        resolve(false);
      }, FLUSH_MS);
    });
    try {
      const enabled = await Promise.race([this.ready, limit]);
      if (enabled && this.sink !== null && this.sink !== undefined) await this.sink.flush(FLUSH_MS);
    } catch {
      // 同上。
    } finally {
      clearTimeout(timer);
    }
  }

  private submit(
    name: EventName,
    fields: Readonly<Record<string, unknown>>,
    error?: ObsRecord["error"],
  ): void {
    if (this.sink === null) return;
    const fail = ERROR_EVENTS.has(name);
    const key = fail ? `${name}|${String(fields["where"])}|${String(fields["error_type"])}` : name;
    if (!this.limiter.allow(key, fail)) {
      this.dropped = Math.min(this.dropped + 1, 1000);
      return;
    }
    const merged = this.dropped > 0 ? { ...fields, dropped: this.dropped } : fields;
    const entry = makeRecord(name, this.options.context, merged, error);
    if (this.sink === undefined) {
      if (this.queue.length < QUEUE_MAX) this.queue.push(entry);
      else this.dropped += 1;
      return;
    }
    this.dropped = 0;
    this.send(this.sink, entry);
  }

  private send(sink: Sink, entry: ObsRecord): void {
    try {
      sink.capture(entry);
    } catch {
      // 同上。
    }
  }
}

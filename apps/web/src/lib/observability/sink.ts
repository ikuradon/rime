import type { ObsRecord } from "./validate.ts";

/** 検証済みの記録の送り先。Sentry の SDK はこの向こう側（sentry-sink.ts）にだけある。 */
export interface Sink {
  capture(record: ObsRecord): void;
  /** 送信の完了を待つ。タイムアウトしたら false。 */
  flush(timeoutMs: number): Promise<boolean>;
}

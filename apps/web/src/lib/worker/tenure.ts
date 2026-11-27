import { RELEASE_MS } from "./transport.ts";

/**
 * 後始末（release と確認の保存）の所有期間と共通の上限（RELEASE_MS）。
 * 後始末が始まった時点から一度だけ数え、満了で通信と保存に渡す signal を失効させる。
 * ロックを放す前に必ず end() する（放した後は何も送らない）。
 */
export class Tenure {
  private readonly control = new AbortController();
  private readonly releaseControl = new AbortController();
  private readonly limit = Promise.withResolvers<void>();
  private readonly releaseLimit = Promise.withResolvers<void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private releaseTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly reserveMs = 0) {}

  /** 確認の終了の保存に渡す signal。 */
  get mailboxSignal(): AbortSignal {
    return this.control.signal;
  }

  get releaseSignal(): AbortSignal {
    return this.releaseControl.signal;
  }

  get releaseExpired(): Promise<void> {
    return this.releaseLimit.promise;
  }

  /** 上限の満了で解ける。 */
  get expired(): Promise<void> {
    return this.limit.promise;
  }

  /** 後始末が始まった。最初の一回だけ上限を数え始める。 */
  start = (): void => {
    this.timer ??= setTimeout(() => {
      this.expireRelease();
      this.control.abort();
      this.limit.resolve();
    }, RELEASE_MS);
  };

  /** release が先なら、共有の上限内で終了を保存する時間を先に確保する。 */
  startRelease = (): void => {
    if (this.timer !== undefined) return;
    this.start();
    if (this.reserveMs > 0)
      this.releaseTimer = setTimeout(() => {
        this.expireRelease();
      }, RELEASE_MS - this.reserveMs);
  };

  private expireRelease(): void {
    this.releaseControl.abort();
    this.releaseLimit.resolve();
  }

  end(): void {
    clearTimeout(this.timer);
    clearTimeout(this.releaseTimer);
    this.releaseControl.abort();
    this.control.abort();
  }
}

import { RELEASE_MS } from "./transport.ts";

/**
 * 後始末（release と確認の保存）の所有期間と共通の上限（RELEASE_MS）。
 * 後始末が始まった時点から一度だけ数え、満了で通信と保存に渡す signal を失効させる。
 * ロックを放す前に必ず end() する（放した後は何も送らない）。
 */
export class Tenure {
  private readonly control = new AbortController();
  private readonly limit = Promise.withResolvers<void>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  /** release に渡す signal（失効後は release を始めず、送信中のものも打ち切る）。 */
  get signal(): AbortSignal {
    return this.control.signal;
  }

  /** 上限の満了で解ける。 */
  get expired(): Promise<void> {
    return this.limit.promise;
  }

  /** 後始末が始まった。最初の一回だけ上限を数え始める。 */
  start = (): void => {
    this.timer ??= setTimeout(() => {
      this.control.abort();
      this.limit.resolve();
    }, RELEASE_MS);
  };

  end(): void {
    clearTimeout(this.timer);
    this.control.abort();
  }
}

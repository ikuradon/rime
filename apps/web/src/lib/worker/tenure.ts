import { RELEASE_MS } from "./transport.ts";

/**
 * 後始末（release）の所有期間と、共通の上限（RELEASE_MS）。timer・ask の期限・署名器の失敗・例外のどの経路で
 * release が始まっても、最初の一回だけ数え始め、満了で release の signal を失効させる。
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

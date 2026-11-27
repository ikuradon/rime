/** 指定のミリ秒だけ待つ。 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) return Promise.resolve();
  return new Promise<void>((done) => {
    const complete = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", complete);
      done();
    };
    const timer = setTimeout(complete, ms);
    signal?.addEventListener("abort", complete, { once: true });
  });
}

/** 失敗しても続けたい後片付けに使う。 */
export function ignore(): void {
  // 何もしない
}

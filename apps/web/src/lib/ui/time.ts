/** 指定のミリ秒だけ待つ。 */
export function sleep(ms: number): Promise<void> {
  return new Promise<void>((done) => {
    setTimeout(done, ms);
  });
}

/** 失敗しても続けたい後片付けに使う。 */
export function ignore(): void {
  // 何もしない
}

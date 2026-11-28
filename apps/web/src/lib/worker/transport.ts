/** どちらかが abort したら abort する signal（AbortSignal.any は iOS 17.4 以降なので自前で組む）。 */
export function either(first: AbortSignal, second: AbortSignal): AbortSignal {
  const controller = new AbortController();
  for (const source of [first, second]) {
    if (source.aborted) controller.abort(source.reason);
    else
      source.addEventListener(
        "abort",
        () => {
          controller.abort(source.reason);
        },
        { once: true },
      );
  }
  return controller.signal;
}

/** 渡された signal（ジョブの締め切り）で、すべての通信を打ち切れる fetch。 */
export function abortableFetch(
  signal: AbortSignal,
  base: typeof fetch = globalThis.fetch.bind(globalThis),
): typeof fetch {
  return (input, init) => {
    const active = init?.signal ? either(signal, init.signal) : signal;
    if (active.aborted) {
      const reason: unknown = active.reason;
      return Promise.reject(
        reason instanceof Error
          ? reason
          : new DOMException("The operation was aborted", "AbortError"),
      );
    }
    return base(input, { ...init, signal: active });
  };
}

/** 後始末（release）の所有期間の上限（ミリ秒）。切断（cut）から数え、後始末全体で共通。 */
export const RELEASE_MS = 5000;

/**
 * ジョブの signal で通信を打ち切る fetch。ただし `/release` だけは、その abort では打ち切らず、
 * 後始末の所有期間の signal（releaseSignal）が有効な間だけ送る。
 * releaseSignal は SW がロックを放す前に失効する。失効後は release を新しく始めず、送信中のものも打ち切る
 * （放した後は何も送らない）。release が止まったら所有期間の満了で諦め、サーバのリースの満了に任せる。
 */
export function gatedFetch(
  signal: AbortSignal,
  releaseSignal: AbortSignal,
  base: typeof fetch = globalThis.fetch.bind(globalThis),
  /** release を始めるたびに呼ぶ。どの経路で始まっても、呼び出し側が同じ所有期間と上限を数え始める。 */
  onRelease?: () => void,
): typeof fetch {
  const gated = abortableFetch(signal, base);
  return (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (!new URL(url, "http://local.invalid").pathname.endsWith("/release"))
      return gated(input, init);
    if (releaseSignal.aborted)
      return Promise.reject(new DOMException("tenure ended", "AbortError"));
    onRelease?.();
    return base(input, { ...init, signal: releaseSignal });
  };
}

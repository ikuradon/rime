/** どちらかが abort したら abort する signal（AbortSignal.any は iOS 17.4 以降なので自前で組む）。 */
function either(first: AbortSignal, second: AbortSignal): AbortSignal {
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
  return (input, init) =>
    base(input, { ...init, signal: init?.signal ? either(signal, init.signal) : signal });
}

/** 後始末の release をサーバに届けるための上限（ミリ秒）。ジョブの signal の abort とは別に数える。 */
export const RELEASE_MS = 5000;

/**
 * ジョブの signal で通信を打ち切る fetch。ただし `/release` だけは、その abort では打ち切らず、
 * 上限（RELEASE_MS）つきの別の signal で送る（abort の後でも署名器の後始末の release がサーバに届く）。
 * release が止まったときはその上限で諦め、サーバのリースの満了に任せる。
 */
export function gatedFetch(
  signal: AbortSignal,
  base: typeof fetch = globalThis.fetch.bind(globalThis),
): typeof fetch {
  const gated = abortableFetch(signal, base);
  return (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const release = new URL(url, "http://local.invalid").pathname.endsWith("/release");
    return release
      ? base(input, { ...init, signal: AbortSignal.timeout(RELEASE_MS) })
      : gated(input, init);
  };
}

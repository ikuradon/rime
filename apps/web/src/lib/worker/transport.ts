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

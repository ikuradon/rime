import { ApiFailure, jobProtocol } from "../api/index.ts";
import type { ServerClock } from "./clock.ts";
import { ClockedApi } from "./clocked-api.ts";
import { abortableFetch } from "./transport.ts";

interface RuntimeLike {
  origin: string;
  requestOrigin?: string | undefined;
  transport?: typeof fetch | undefined;
  protocol?: 1 | 2;
}

/**
 * サーバの時刻を取って時計を補正する。**WASM の初期化を待つ間も含めて**、全体で timeoutMs の上限
 * （上限は呼び出しの最初から数える）。取れなければ false（端末の時計だけで有効な claim を中断しない）。
 */
export async function boundedSync(
  clock: ServerClock,
  getRuntime: () => Promise<RuntimeLike>,
  timeoutMs: number,
): Promise<boolean> {
  if (clock.known) return true;
  const signal = AbortSignal.timeout(timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
    }, timeoutMs);
  });
  const work = (async (): Promise<boolean> => {
    const rt = await getRuntime();
    const api = new ClockedApi(
      clock,
      rt.origin,
      rt.protocol ?? jobProtocol,
      undefined,
      abortableFetch(signal, rt.transport),
      rt.requestOrigin ?? rt.origin,
    );
    await api.server();
    return clock.known;
  })().catch((error: unknown) => {
    if (error instanceof ApiFailure && error.code === "protocol_mismatch") throw error;
    return false as const;
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

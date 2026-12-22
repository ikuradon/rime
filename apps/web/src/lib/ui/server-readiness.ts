import { isRecord } from "../api/error.ts";
import type { Runtime } from "./runtime.ts";

/**
 * `answered` は、つながったが、保存できるかは分からない（この入口を知らない前の版のサーバーなど）。`unknown` は、
 * サーバーが遅いときなど。故障とは言わない。
 */
export type Readiness = "ready" | "failing" | "unreachable" | "answered" | "unknown";

const TIMEOUT_MS = 10_000;

/** サーバーが依頼を保存できるかを、鍵を使わずに尋ねる。 */
export async function readiness(
  rt: Pick<Runtime, "origin" | "requestOrigin" | "transport">,
  signal?: AbortSignal,
): Promise<Readiness> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const limit = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  try {
    const response = await (rt.transport ?? fetch)(`${rt.requestOrigin ?? rt.origin}/v1/ready`, {
      cache: "no-store",
      credentials: "omit",
      signal: limit,
    });
    if (response.status === 204) return "ready";
    if (![502, 503, 504].includes(response.status)) return "answered";
    // 手前のプロキシの 503 は、サーバーの答えではない。
    const body: unknown = await response.json().catch(() => null);
    const error = isRecord(body) ? body["error"] : undefined;
    return isRecord(error) && error["code"] === "unavailable" ? "failing" : "unreachable";
  } catch {
    return limit.aborted ? "unknown" : "unreachable";
  }
}

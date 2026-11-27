import { describe, expect, it } from "vite-plus/test";
import { abortableFetch } from "./transport.ts";

/** signal が abort したら reject する fetch。 */
const hanging: typeof fetch = (_input, init) =>
  new Promise((_resolve, reject) => {
    if (init?.signal?.aborted === true) reject(new DOMException("aborted", "AbortError"));
    init?.signal?.addEventListener("abort", () => {
      reject(new DOMException("aborted", "AbortError"));
    });
  });

describe("abortableFetch", () => {
  it("cuts a clock request that does not answer within its timeout signal (L19)", async () => {
    await expect(
      abortableFetch(AbortSignal.timeout(20), hanging)("https://rime.example/v1/server"),
    ).rejects.toThrow(/aborted|timed out/iu);
  });

  it("cuts a stuck request when the job deadline signal aborts", async () => {
    const controller = new AbortController();
    const pending = abortableFetch(controller.signal, hanging)("https://rime.example/v1/x");
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/u);
  });

  it("still honours the request's own signal and an already-aborted deadline", async () => {
    const own = new AbortController();
    const pending = abortableFetch(new AbortController().signal, hanging)("https://x.example/", {
      signal: own.signal,
    });
    own.abort();
    await expect(pending).rejects.toThrow(/aborted/u);
    await expect(
      abortableFetch(AbortSignal.abort(), hanging)("https://x.example/"),
    ).rejects.toThrow(/aborted/u);
  });
});

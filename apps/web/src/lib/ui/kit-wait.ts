import { storageLost } from "./storage-lost.ts";

/**
 * Runs `work`, and runs it again when the page is in front if the storage was lost around a time in the background
 * (t549: iOS can end the storage of a hidden app). A loss with the page in front all the time is thrown as it is, so
 * one time in the background allows one more run. `work` has to settle by itself once `signal` is aborted.
 */
export async function acrossBackground<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  /* oxlint-disable eslint/no-await-in-loop -- one run at a time */
  for (;;) {
    let hidden = document.visibilityState === "hidden";
    const watch = (): void => {
      hidden ||= document.visibilityState === "hidden";
    };
    document.addEventListener("visibilitychange", watch);
    try {
      return await work();
    } catch (error) {
      if (!hidden || signal.aborted || storageLost(error) === undefined) throw error;
    } finally {
      document.removeEventListener("visibilitychange", watch);
    }
    await inFront(signal);
  }
  /* oxlint-enable eslint/no-await-in-loop */
}

function inFront(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const settle = (): void => {
      if (document.visibilityState === "hidden" && !signal.aborted) return;
      document.removeEventListener("visibilitychange", settle);
      signal.removeEventListener("abort", settle);
      resolve();
    };
    document.addEventListener("visibilitychange", settle);
    signal.addEventListener("abort", settle);
    settle();
  });
}

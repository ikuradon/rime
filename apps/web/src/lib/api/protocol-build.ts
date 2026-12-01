import type { Plugin } from "vite-plus";

/** Web, its service worker, and the kit use Vite's resolved value. */
export function validateJobProtocol(): Plugin {
  return {
    name: "rime-job-protocol",
    configResolved({ env }) {
      const protocol: unknown = env["VITE_RIME_JOB_PROTOCOL"];
      if (protocol !== undefined && protocol !== "1" && protocol !== "2") {
        throw new Error("VITE_RIME_JOB_PROTOCOL must be 1 or 2");
      }
    },
  };
}

import { verifySavedKit, type KitWasm } from "../../../web/src/lib/account/recovery-kit.ts";
import type { DbSource } from "../../../web/src/lib/storage/index.ts";
import { sleep } from "../../../web/src/lib/ui/time.ts";

interface Verification {
  wasm: KitWasm;
  db: DbSource;
  origin: string;
  file: Uint8Array;
  signal?: AbortSignal;
  fetcher: typeof fetch;
}

/** D1 can be a background tab while it detects activation and publishes. */
export async function waitForSavedKit(
  { wasm, db, origin, file, signal, fetcher }: Verification,
  timeoutMs = 65_000,
): Promise<void> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const stop = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  const transport: typeof fetch = (input, init) =>
    fetcher(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([stop, init.signal]) : stop,
    });
  /* oxlint-disable eslint/no-await-in-loop */
  for (;;) {
    signal?.throwIfAborted();
    if (timeout.aborted) throw new Error("kit_log_pending");
    try {
      await verifySavedKit(wasm, db, origin, file, transport);
      return;
    } catch {
      await sleep(3000, stop);
    }
  }
  /* oxlint-enable eslint/no-await-in-loop */
}

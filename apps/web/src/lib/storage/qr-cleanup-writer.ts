import { connectionState } from "./connection-state.ts";
import { onSuccess, write, type DbSource } from "./db.ts";
import { OWNER, parseOwner, readCurrent, type Owner } from "./ownership-rows.ts";
import { STORES } from "./schema.ts";
import {
  backingConnection,
  checkWriter,
  issueWriter,
  scheduleWriterDeadline,
  type Writer,
  type WriterState,
} from "./writer-source.ts";

// oxlint-disable-next-line eslint/max-lines-per-function -- Closing and cleanup keep the original Web Lock.
export async function cleanupQr(
  db: DbSource,
  owner: Owner,
  previous: WriterState,
  work: (writer: Writer) => Promise<void>,
): Promise<void> {
  const expire = new AbortController();
  const signal = AbortSignal.any([
    expire.signal,
    connectionState(backingConnection(db)).lifetime(),
    AbortSignal.timeout(20_000),
  ]);
  const closedGeneration = await write(
    db,
    "registration-owner",
    false,
    (tx, done) => {
      const meta = tx.objectStore(STORES.meta);
      onSuccess<unknown>(meta.get(OWNER), (raw) => {
        const current = parseOwner(raw);
        if (current?.id !== owner.id || !current.held || current.generation !== owner.generation)
          return;
        readCurrent(meta, (device) => {
          if (device.key !== previous.current.key || device.revision !== previous.current.revision)
            return;
          meta.put({ ...owner, cleanup: true }, OWNER);
          done(true);
        });
      });
    },
    signal,
  );
  if (!closedGeneration) return;
  const state: WriterState = {
    ...previous,
    cleanup: true,
    expire,
    signal,
    wallDeadline: Date.now() + 20_000,
    monotonicDeadline: performance.now() + 20_000,
    pending: new Set(),
  };
  delete state.timer;
  const closed = Promise.withResolvers<void>();
  const stop = (): void => {
    closed.resolve();
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    checkWriter(state);
    scheduleWriterDeadline(state);
    await Promise.race([closed.promise, work(issueWriter(state))]);
  } finally {
    expire.abort();
    clearTimeout(state.timer);
    signal.removeEventListener("abort", stop);
    await Promise.allSettled(state.pending);
  }
}

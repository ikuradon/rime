import { sameActiveDevice, type CurrentDeviceRef } from "./current-device.ts";
import { onSuccess, write, type DbSource } from "./db.ts";
import { STORES } from "./schema.ts";
import { either } from "../worker/transport.ts";

declare const capability: unique symbol;
export interface JobWriter {
  readonly [capability]: true;
}

interface JobState {
  account: string;
  job: string;
  id: string;
  signal: AbortSignal;
  current?: CurrentDeviceRef;
  db?: DbSource;
  fenceKey?: string;
}

interface Locks {
  request<T>(
    name: string,
    options: { ifAvailable: true },
    use: (lock: object | null) => Promise<T>,
  ): Promise<T>;
}

const jobs = new WeakMap<JobWriter, JobState>();

export function withJobWriter<T>(
  locks: Locks,
  account: string,
  job: string,
  run: (writer: JobWriter | null) => Promise<T>,
): Promise<T> {
  return locks.request(`rime-job:${account}:${job}`, { ifAvailable: true }, async (lock) => {
    if (lock === null) return run(null);
    const tenure = new AbortController();
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only this callback issues the brand
    const writer = Object.freeze({}) as JobWriter;
    const state: JobState = { account, job, id: crypto.randomUUID(), signal: tenure.signal };
    jobs.set(writer, state);
    try {
      return await run(writer);
    } finally {
      tenure.abort();
      if (state.db !== undefined && state.fenceKey !== undefined)
        await release(state.db, state.fenceKey, state.id);
    }
  });
}

function stateOf(writer: JobWriter): JobState {
  const state = jobs.get(writer);
  if (state === undefined) throw new TypeError("invalid job Writer");
  state.signal.throwIfAborted();
  return state;
}

const prefix = (origin: string, account: string, device: string) =>
  `job-fence:${origin}:${account}:${device}:`;

export function jobFenceKey(ref: CurrentDeviceRef, account: string, job: string): string {
  return prefix(ref.origin, account, ref.key) + job;
}

export function closeJobFencesIn(tx: IDBTransaction, ref: CurrentDeviceRef, account: string): void {
  const scope = prefix(ref.origin, account, ref.key);
  tx.objectStore(STORES.meta).delete(IDBKeyRange.bound(scope, `${scope}￿`));
}

function release(db: DbSource, key: string, id: string): Promise<void> {
  return write(
    db,
    "job-fence",
    undefined,
    (tx) => {
      const meta = tx.objectStore(STORES.meta);
      onSuccess<unknown>(meta.get(key), (fence) => {
        if (fence === id) meta.delete(key);
      });
    },
    AbortSignal.timeout(2000),
  ).catch(() => {});
}

/** Bind a held lock to the authenticated local account before the first job I/O. */
export async function fenceJob(
  db: DbSource,
  writer: JobWriter,
  current: CurrentDeviceRef,
  signal: AbortSignal,
): Promise<boolean> {
  const state = stateOf(writer);
  if (state.db !== undefined || current.account !== state.account) return false;
  state.db = db;
  const key = jobFenceKey(current, state.account, state.job);
  state.fenceKey = key;
  const fenced = await write(
    db,
    "job-fence",
    false,
    (tx, done) => {
      sameActiveDevice(tx, db, current, () => {
        state.signal.throwIfAborted();
        tx.objectStore(STORES.meta).put(state.id, key);
        done(true);
      });
    },
    either(state.signal, signal),
  );
  if (fenced) state.current = current;
  return fenced;
}

export function jobSignal(writer: JobWriter, signal?: AbortSignal): AbortSignal {
  const own = stateOf(writer).signal;
  return signal === undefined ? own : either(own, signal);
}

export function jobDevice(writer: JobWriter): CurrentDeviceRef | undefined {
  return stateOf(writer).current;
}

export function sameJob(
  tx: IDBTransaction,
  writer: JobWriter,
  ref: CurrentDeviceRef,
  job: string | undefined,
  visit: () => void,
): void {
  const state = stateOf(writer);
  if (
    state.current !== ref ||
    state.fenceKey === undefined ||
    (job !== undefined && state.job !== job)
  )
    return;
  onSuccess<unknown>(tx.objectStore(STORES.meta).get(state.fenceKey), (fence) => {
    state.signal.throwIfAborted();
    if (fence === state.id) visit();
  });
}

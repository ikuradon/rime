/**
 * t511 (M1): the records of `write-marks.ts`, the database they live in, and how they are read and judged.
 *
 * The database is their own: WebKit runs one readwrite per database, and a ring write (`diagnostic-ring.ts`, a
 * read-modify-write) held by a frozen context would keep every later mark in the queue. Outside the sync-rules
 * validation closure.
 */
import { isRecord } from "../api/error.ts";
import { Connection } from "./connection.ts";
import { transact } from "./db.ts";
import { diagnosticUuid } from "./diagnostic-fields.ts";
import { STORES } from "./schema.ts";
import { settleOnStall } from "./stall.ts";

/** A readwrite that has not started this long is marked as waiting. */
export const WAITING_MS = 2000;
/** A started write this old that has not ended is a holder even when nothing was seen waiting behind it. */
export const HOLDER_MS = 3000;

export const WRITE_MARKS_DB_NAME = "rime-write-marks";
export const WRITE_MARK_PREFIX = "write-mark:";
export const WRITE_PROOF_PREFIX = "write-proof:";

const prefixRange = (prefix: string): IDBKeyRange => IDBKeyRange.bound(prefix, `${prefix}\uFFFF`);
export const writeMarkRange = (): IDBKeyRange => prefixRange(WRITE_MARK_PREFIX);
export const writeProofRange = (): IDBKeyRange => prefixRange(WRITE_PROOF_PREFIX);

const databases = new WeakMap<Connection, Connection>();

/** The marks' database next to the main connection `main` (one connection per main connection). */
export function writeMarksDatabase(main: Connection): Connection {
  let marks = databases.get(main);
  if (marks === undefined) {
    marks = new Connection({ name: WRITE_MARKS_DB_NAME });
    databases.set(main, marks);
  }
  return marks;
}

export interface WriteMark {
  context: "page" | "sw";
  /** Random ID of the page document or of the service worker global (a start of it). */
  instance: string;
  build?: string;
  /** The storage operation (a code name), when its caller named one. */
  label?: string;
  /** Store names joined with `+`. */
  stores: string;
  state: "started" | "waiting";
  /** `started`: the first success. `waiting`: when the transaction was asked for. */
  since: number;
  /** The last time the context wrote this mark (its last sign of life). */
  aliveAt: number;
  /** Read side only: a later write on the same stores started, so the mark's transaction no longer holds. */
  releasedAt?: number;
}

/** A context's write on `stores` started at `at`: every older write of others on those stores has ended. */
export interface WriteProof {
  instance: string;
  stores: string;
  at: number;
}

const storeNames: ReadonlySet<string> = new Set(Object.values(STORES));
const code = /^[a-z][a-z0-9-]{0,39}$/u;
const build = /^[0-9A-Za-z._-]{1,40}$/u;

function time(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

// oxlint-disable-next-line eslint/complexity -- one check per stored field
export function markFrom(value: unknown): WriteMark | undefined {
  if (!isRecord(value)) return undefined;
  const { context, instance, stores, state, since, aliveAt, label } = value;
  const version = value["build"];
  if (
    (context !== "page" && context !== "sw") ||
    typeof instance !== "string" ||
    !diagnosticUuid.test(instance) ||
    typeof stores !== "string" ||
    !stores.split("+").every((name) => storeNames.has(name)) ||
    (state !== "started" && state !== "waiting") ||
    !time(since) ||
    !time(aliveAt)
  )
    return undefined;
  return {
    context,
    instance,
    stores,
    state,
    since,
    aliveAt,
    ...(typeof version === "string" && build.test(version) && { build: version }),
    ...(typeof label === "string" && code.test(label) && { label }),
  };
}

export function proofFrom(value: unknown): WriteProof | undefined {
  if (!isRecord(value)) return undefined;
  const { instance, stores, at } = value;
  return typeof instance === "string" && typeof stores === "string" && time(at)
    ? { instance, stores, at }
    : undefined;
}

/** `mark` with the first proof of another context that it no longer holds. */
function released(mark: WriteMark, proofs: readonly WriteProof[]): WriteMark {
  const held = new Set(mark.stores.split("+"));
  const times = proofs
    .filter(
      (proof) =>
        proof.instance !== mark.instance &&
        proof.at > mark.since &&
        proof.stores.split("+").some((name) => held.has(name)),
    )
    .map((proof) => proof.at);
  return times.length === 0 ? mark : { ...mark, releasedAt: Math.min(...times) };
}

function readMarks(marks: Connection, signal: AbortSignal): Promise<WriteMark[]> {
  return transact<WriteMark[]>(
    marks,
    [STORES.workerDiagnostics],
    "readonly",
    [],
    (tx, done) => {
      const store = tx.objectStore(STORES.workerDiagnostics);
      const proofs = store.getAll(writeProofRange());
      const values = store.getAll(writeMarkRange());
      values.addEventListener("success", () => {
        const known = (proofs.result as unknown[]).flatMap((value) => proofFrom(value) ?? []);
        done(
          (values.result as unknown[])
            .flatMap((value) => markFrom(value) ?? [])
            .map((mark) => released(mark, known))
            .toSorted((a, b) => a.since - b.since),
        );
      });
    },
    signal,
  );
}

/** The marks of every context next to `main`, oldest first, bounded like the page's other diagnostics reads. */
export function loadWriteMarks(main: Connection): Promise<WriteMark[]> {
  return settleOnStall("diagnostics-read", (signal) => readMarks(writeMarksDatabase(main), signal));
}

export interface SortedWriteMarks {
  /** Started, not ended, and either old or with a write waiting behind it. */
  holders: WriteMark[];
  /** Asked for and not started in time. */
  waiting: WriteMark[];
  /** Started and released later, with nothing seen waiting: most likely a context that was closed mid-write. */
  unfinished: WriteMark[];
}

export function sortWriteMarks(marks: readonly WriteMark[], now: number): SortedWriteMarks {
  const waiting = marks.filter((mark) => mark.state === "waiting");
  const holders: WriteMark[] = [];
  const unfinished: WriteMark[] = [];
  for (const mark of marks) {
    if (mark.state !== "started") continue;
    const { since, releasedAt } = mark;
    const blocked = waiting.some(
      (other) =>
        other.since + WAITING_MS >= since && (releasedAt === undefined || other.since < releasedAt),
    );
    if (blocked || (releasedAt === undefined && now - since >= HOLDER_MS)) holders.push(mark);
    else if (releasedAt !== undefined) unfinished.push(mark);
  }
  return { holders, waiting, unfinished };
}

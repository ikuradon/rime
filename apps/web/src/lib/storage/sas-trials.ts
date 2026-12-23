import { ApiFailure, isRecord } from "../api/error.ts";
import { commit, onSuccess, write } from "./db.ts";
import { STORES } from "./schema.ts";
import {
  checkWriter,
  MAX_REGISTRATION_MS,
  scheduleWriterDeadline,
  writerState,
  type Writer,
  type WriterState,
} from "./writer-source.ts";

const DAY = 86_400_000;
const STARTS = 3;
// The server keeps cancelled mailboxes too. Include its two authentication skew windows.
const MAILBOX_WINDOW = 12 * 60_000;
const LIVE_PER_D2 = 2;

function sasPrefix(origin: string): string {
  return `sas:${origin}:`;
}

export function isSid(sid: string): boolean {
  return /^[a-f0-9]{32}$/u.test(sid) && sid !== "0".repeat(32);
}

export class SasStartRejected extends Error {
  constructor(
    readonly reason: "used" | "budget" | "clock" | "mailboxes",
    readonly retryAfterMs?: number,
  ) {
    super("SAS start rejected");
  }
}

type StartRow = Readonly<Record<string, string | number>> & { readonly startedAt: number };

interface SpentStart {
  budget: string;
  sidKey: string;
  row: StartRow;
}

/**
 * D1: spend a slot and claim the sid of the typed code. Gives one way to return this exact record.
 */
export async function recordSasStart(writer: Writer, sid: string): Promise<() => Promise<boolean>> {
  return returnSasStart(writer, await spendStart(writer, "d1", sid));
}

/**
 * D2: spend a slot and claim the sid of a new code. A code whose sid this browser has used is
 * replaced in the same transaction. Only the sid is stored.
 */
export async function recordNewSasStart<T extends { readonly sid: string }>(
  writer: Writer,
  create: () => T,
): Promise<T> {
  let chosen = create();
  await spendStart(writer, "d2", chosen.sid, () => {
    chosen = create();
    return chosen.sid;
  });
  return chosen;
}

function startRow(
  state: WriterState,
  role: "d1" | "d2",
  key: string,
  sid: string,
  startedAt: number,
): StartRow {
  const { generation, owner } = state;
  return { v: 5, mode: "sas", role, generation, owner, key, startedAt, sid };
}

// oxlint-disable-next-line eslint/max-lines-per-function -- The SID, budget and mailbox checks share a transaction.
async function spendStart(
  writer: Writer,
  role: "d1" | "d2",
  first: string,
  replace?: () => string,
): Promise<SpentStart> {
  const state = writerState(writer);
  if (
    state?.sas !== "selected" ||
    state.current.key === null ||
    state.kind !== (role === "d1" ? "offer" : "join")
  )
    throw new ApiFailure("invalid_request");
  const key = state.current.key;
  const prefix = sasPrefix(state.origin);
  const budget = prefix + "starts";
  const sidPrefix = prefix + "sid:";
  const spent = await write<SpentStart | undefined>(
    writer,
    "sas-start",
    undefined,
    (tx, done, fail) => {
      if (state.sas !== "selected") throw new ApiFailure("invalid_request");
      const meta = tx.objectStore(STORES.meta);
      const claim = (sid: string): void => {
        if (!isSid(sid)) {
          fail(new ApiFailure("invalid_request"));
          return;
        }
        const sidKey = sidPrefix + sid;
        onSuccess(meta.count(sidKey), (count) => {
          if (count === 0) spend(sid, sidKey);
          else if (replace === undefined) fail(new SasStartRejected("used"));
          else claim(replace());
        });
      };
      const spend = (sid: string, sidKey: string): void => {
        onSuccess<unknown>(meta.get(budget), (saved) => {
          const now = Date.now();
          let starts: number[];
          try {
            starts = readBudget(saved, now);
            if (starts.length >= STARTS) throw new SasStartRejected("budget");
          } catch (error) {
            fail(error);
            return;
          }
          const record = () => {
            meta.put([...starts, now], budget);
            const row = startRow(state, role, key, sid, now);
            meta.add(row, sidKey);
            done({ budget, sidKey, row });
          };
          if (role === "d1" || starts.length < LIVE_PER_D2) {
            record();
            return;
          }
          const range = IDBKeyRange.bound(sidPrefix, sidPrefix + "\uFFFF");
          onSuccess<unknown[]>(meta.getAll(range), (rows) => {
            const wait = mailboxWait(rows, key, now);
            if (wait > 0) fail(new SasStartRejected("mailboxes", wait));
            else record();
          });
        });
      };
      claim(first);
    },
  );
  if (spent === undefined) throw new ApiFailure("storage_failed");
  state.sas = "comparison";
  return spent;
}

/** The origin is part of both keys. The ordinary writer checks cover ownership and lease expiry. */
function returnSasStart(
  writer: Writer,
  { budget, sidKey, row: recorded }: SpentStart,
): () => Promise<boolean> {
  let tried = false;
  return async () => {
    if (tried || writerState(writer)?.sas !== "comparison") return false;
    tried = true;
    const returned = await write(writer, "sas-start", false, (tx, done, fail) => {
      const meta = tx.objectStore(STORES.meta);
      onSuccess<unknown>(meta.get(sidKey), (row) => {
        if (
          !isRecord(row) ||
          Object.keys(row).length !== Object.keys(recorded).length ||
          Object.entries(recorded).some(([field, value]) => row[field] !== value)
        )
          return;
        onSuccess<unknown>(meta.get(budget), (saved) => {
          try {
            const starts = budgetTimestamps(saved);
            const index = starts.indexOf(recorded.startedAt);
            if (index === -1) return;
            meta.delete(sidKey);
            starts.splice(index, 1);
            meta.put(starts, budget);
            done(true);
          } catch (error) {
            fail(error);
          }
        });
      });
    });
    return returned;
  };
}

function mailboxWait(rows: unknown[], key: string, now: number): number {
  const recent = rows.flatMap((row) => {
    if (!isRecord(row) || row["role"] !== "d2" || row["key"] !== key) return [];
    const publishing = row["publishingAt"];
    return isTimestamp(publishing) && now - publishing < MAILBOX_WINDOW ? [publishing] : [];
  });
  const threshold = recent.toSorted((a, b) => b - a)[LIVE_PER_D2 - 1];
  return threshold === undefined ? 0 : threshold + MAILBOX_WINDOW - now;
}

/** Record a signed create before transport, even when its result will be unknown. */
export function recordSasPublishing(writer: Writer, sid: string): Promise<void> {
  const state = writerState(writer);
  if (state?.kind !== "join" || state.sas !== "comparison" || !isSid(sid))
    return Promise.reject(new ApiFailure("invalid_request"));
  const sidKey = sasPrefix(state.origin) + "sid:" + sid;
  return commit(writer, "sas-start", (tx, fail) => {
    const meta = tx.objectStore(STORES.meta);
    onSuccess<unknown>(meta.get(sidKey), (row) => {
      if (
        !isRecord(row) ||
        row["v"] !== 5 ||
        row["mode"] !== "sas" ||
        row["role"] !== "d2" ||
        row["owner"] !== state.owner ||
        row["generation"] !== state.generation ||
        row["key"] !== state.current.key ||
        row["sid"] !== sid ||
        !isTimestamp(row["startedAt"]) ||
        (row["publishingAt"] !== undefined && !isTimestamp(row["publishingAt"]))
      ) {
        fail(new ApiFailure("storage_failed"));
        return;
      }
      const publishingAt = Math.max(Date.now(), row["startedAt"], row["publishingAt"] ?? 0);
      meta.put({ ...row, publishingAt }, sidKey);
    });
  });
}

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function budgetTimestamps(saved: unknown): number[] {
  if (saved === undefined) return [];
  if (!Array.isArray(saved) || saved.length > STARTS) throw new ApiFailure("storage_failed");
  const starts: number[] = [];
  for (const stamp of saved as unknown[]) {
    if (!isTimestamp(stamp)) throw new ApiFailure("storage_failed");
    starts.push(stamp);
  }
  return starts;
}

function readBudget(saved: unknown, now: number): number[] {
  const starts = budgetTimestamps(saved);
  if (starts.some((stamp) => stamp > now)) throw new SasStartRejected("clock");
  return starts.filter((stamp) => now - stamp < DAY);
}

/** A SAS owner may enter the enrollment phase once, bounded by its own finish. */
export function beginSasEnrollment(writer: Writer, remaining: number): void {
  const state = writerState(writer);
  if (state?.sas !== "comparison" || !(remaining > 0 && remaining <= MAX_REGISTRATION_MS))
    throw new ApiFailure("enrollment_closed");
  checkWriter(state);
  state.sas = "enrollment";
  state.recipientDeadline = true;
  state.wallDeadline = Date.now() + remaining;
  state.monotonicDeadline = performance.now() + remaining;
  scheduleWriterDeadline(state);
}

import { ApiFailure, isRecord } from "../api/error.ts";
import { commit, onSuccess, write } from "./db.ts";
import { STORES } from "./schema.ts";
import {
  checkWriter,
  MAX_REGISTRATION_MS,
  scheduleWriterDeadline,
  writerState,
  type Writer,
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

/** Spend a slot and claim a previously unused sid before generating a commitment. */
export class SasStartRejected extends Error {
  constructor(
    readonly reason: "used" | "budget" | "clock" | "mailboxes",
    readonly retryAfterMs?: number,
  ) {
    super("SAS start rejected");
  }
}

// oxlint-disable-next-line eslint/max-lines-per-function -- The SID, budget and mailbox checks share a transaction.
export async function recordSasStart(writer: Writer, sid: string): Promise<void> {
  const state = writerState(writer);
  if (state?.sas !== "selected" || state.current.key === null || !isSid(sid))
    throw new ApiFailure("invalid_request");
  const key = state.current.key;
  const prefix = sasPrefix(state.origin);
  const budget = prefix + "starts";
  const sidPrefix = prefix + "sid:";
  const sidKey = sidPrefix + sid;
  const role = state.kind === "offer" ? "d1" : "d2";
  await write(writer, "sas-start", undefined, (tx, _done, fail) => {
    if (state.sas !== "selected") throw new ApiFailure("invalid_request");
    const meta = tx.objectStore(STORES.meta);
    onSuccess(meta.count(sidKey), (count) => {
      if (count !== 0) {
        fail(new SasStartRejected("used"));
        return;
      }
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
        const spend = () => {
          meta.put([...starts, now], budget);
          meta.add(
            {
              v: 5,
              mode: "sas",
              role,
              generation: state.generation,
              owner: state.owner,
              key,
              startedAt: now,
              sid,
            },
            sidKey,
          );
        };
        if (role === "d1" || starts.length < LIVE_PER_D2) {
          spend();
          return;
        }
        const range = IDBKeyRange.bound(sidPrefix, sidPrefix + "\uFFFF");
        onSuccess<unknown[]>(meta.getAll(range), (rows) => {
          const wait = mailboxWait(rows, key, now);
          if (wait > 0) {
            fail(new SasStartRejected("mailboxes", wait));
            return;
          }
          spend();
        });
      });
    });
  });
  state.sas = "comparison";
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

function readBudget(saved: unknown, now: number): number[] {
  if (saved === undefined) return [];
  if (!Array.isArray(saved) || saved.length > STARTS) throw new ApiFailure("storage_failed");
  const starts: number[] = [];
  for (const stamp of saved as unknown[]) {
    if (!isTimestamp(stamp)) throw new ApiFailure("storage_failed");
    if (stamp > now) throw new SasStartRejected("clock");
    if (now - stamp < DAY) starts.push(stamp);
  }
  return starts;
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

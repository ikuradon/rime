import { ApiFailure } from "../api/error.ts";
import { onSuccess, write } from "./db.ts";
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

export function isSid(sid: string): boolean {
  return /^[a-f0-9]{32}$/u.test(sid) && sid !== "0".repeat(32);
}

/** Spend a slot and claim a previously unused sid before generating a commitment. */
export class SasStartRejected extends Error {
  constructor(readonly reason: "used" | "budget" | "clock") {
    super("SAS start rejected");
  }
}

export async function recordSasStart(writer: Writer, sid: string): Promise<void> {
  const state = writerState(writer);
  if (state?.sas !== "selected" || state.current.key === null || !isSid(sid))
    throw new ApiFailure("invalid_request");
  const key = state.current.key;
  const prefix = "sas:" + state.origin;
  const budget = prefix + ":starts";
  await write(writer, "sas-start", undefined, (tx, _done, fail) => {
    if (state.sas !== "selected") throw new ApiFailure("invalid_request");
    const meta = tx.objectStore(STORES.meta);
    const sidKey = prefix + ":sid:" + sid;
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
        meta.put([...starts, now], budget);
        meta.add(
          {
            v: 5,
            mode: "sas",
            role: state.kind === "offer" ? "d1" : "d2",
            generation: state.generation,
            owner: state.owner,
            key,
            startedAt: now,
            sid,
          },
          sidKey,
        );
      });
    });
  });
  state.sas = "comparison";
}

function readBudget(saved: unknown, now: number): number[] {
  if (saved === undefined) return [];
  if (!Array.isArray(saved) || saved.length > STARTS) throw new ApiFailure("storage_failed");
  const starts: number[] = [];
  for (const stamp of saved as unknown[]) {
    if (typeof stamp !== "number" || !Number.isSafeInteger(stamp) || stamp < 0)
      throw new ApiFailure("storage_failed");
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

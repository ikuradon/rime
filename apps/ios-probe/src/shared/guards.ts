// Runtime checks for JSON that comes back from disk, the network or IndexedDB.

import type { LogEntry } from "./types.ts";

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

/** Checks the fields the UI reads; the entries are only ever written by the server. */
export function isLogEntry(v: unknown): v is LogEntry {
  return (
    isRecord(v) &&
    typeof v["at"] === "number" &&
    typeof v["kind"] === "string" &&
    typeof v["message"] === "string" &&
    (v["pushId"] === null || typeof v["pushId"] === "string") &&
    (v["result"] === null || isRecord(v["result"]))
  );
}

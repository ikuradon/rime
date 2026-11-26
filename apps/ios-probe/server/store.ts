// File-backed state of the probe server: VAPID keys, push subscriptions and the log.
// Shared by the server and the push CLI (both are separate processes), so everything
// is re-read from disk on use and the log is append-only JSON lines.

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { generateVAPIDKeys } from "web-push";
import { isLogEntry, isRecord } from "../src/shared/guards.ts";
import type { LogEntry } from "../src/shared/types.ts";

export const APP_DIR = resolve(import.meta.dirname, "..");
export const DATA_DIR = process.env["RIME_PROBE_DATA"] ?? join(APP_DIR, ".data");

const VAPID_FILE = join(DATA_DIR, "vapid.json");
const SUBS_FILE = join(DATA_DIR, "subscriptions.json");
const LOG_FILE = join(DATA_DIR, "log.jsonl");

export interface VapidKeys {
  readonly publicKey: string;
  readonly privateKey: string;
}

export interface StoredSubscription {
  readonly endpoint: string;
  readonly keys: { readonly p256dh: string; readonly auth: string };
  readonly userAgent: string;
  readonly subscribedAt: number;
}

function ensureDir(): void {
  mkdirSync(DATA_DIR, { recursive: true });
}

/** Generates the VAPID keys on first use. Test keys; the file stays in .data/. */
export function loadVapid(): VapidKeys {
  ensureDir();
  if (existsSync(VAPID_FILE)) {
    const v: unknown = JSON.parse(readFileSync(VAPID_FILE, "utf8"));
    if (isRecord(v) && typeof v["publicKey"] === "string" && typeof v["privateKey"] === "string") {
      return { publicKey: v["publicKey"], privateKey: v["privateKey"] };
    }
    throw new Error(`${VAPID_FILE} is malformed; delete it to generate new keys`);
  }
  const keys = generateVAPIDKeys();
  writeFileSync(VAPID_FILE, JSON.stringify(keys, null, 2), { mode: 0o600 });
  return keys;
}

function isSubscription(v: unknown): v is StoredSubscription {
  return (
    isRecord(v) &&
    typeof v["endpoint"] === "string" &&
    isRecord(v["keys"]) &&
    typeof v["keys"]["p256dh"] === "string" &&
    typeof v["keys"]["auth"] === "string"
  );
}

export function loadSubscriptions(): StoredSubscription[] {
  if (!existsSync(SUBS_FILE)) {
    return [];
  }
  const v: unknown = JSON.parse(readFileSync(SUBS_FILE, "utf8"));
  if (!Array.isArray(v)) {
    throw new TypeError(`${SUBS_FILE} is malformed`);
  }
  const items: unknown[] = v;
  return items.filter((item): item is StoredSubscription => isSubscription(item));
}

/** Replaces an existing subscription with the same endpoint. */
export function saveSubscription(sub: StoredSubscription): void {
  ensureDir();
  const rest = loadSubscriptions().filter((s) => s.endpoint !== sub.endpoint);
  writeFileSync(SUBS_FILE, JSON.stringify([...rest, sub], null, 2), { mode: 0o600 });
}

/** `at` defaults to now; the push CLI passes the moment it started sending. */
export function appendLog(entry: Omit<LogEntry, "at">, at: number = Date.now()): LogEntry {
  ensureDir();
  const full: LogEntry = { at, ...entry };
  appendFileSync(LOG_FILE, `${JSON.stringify(full)}\n`);
  return full;
}

export function readLog(): LogEntry[] {
  if (!existsSync(LOG_FILE)) {
    return [];
  }
  return (
    readFileSync(LOG_FILE, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line): unknown => JSON.parse(line))
      .filter((item): item is LogEntry => isLogEntry(item))
      // push-sent is written after the push service answers, so order by `at`.
      .toSorted((a, b) => a.at - b.at)
  );
}

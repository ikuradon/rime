import type { Connection } from "./connection.ts";
import { onSuccess, transact, write } from "./db.ts";
import { STORES } from "./schema.ts";

const anchorKey = "notification-probe-v6a";
const f2Key = "notification-probe-f2";
const limit = 8;
const lifetime = 30 * 60_000;
export const F2_PROBE_DELAYS_MS = { f2: 1000, f2_5: 5000, f2_10: 10_000 } as const;
export type F2ProbeVariant = keyof typeof F2_PROBE_DELAYS_MS;

export function isF2ProbeVariant(value: unknown): value is F2ProbeVariant {
  return typeof value === "string" && Object.hasOwn(F2_PROBE_DELAYS_MS, value);
}
export const probeReservationId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

interface Reservation {
  id: string;
  expires: number;
  f2?: F2ProbeVariant;
}

function active(value: unknown, now: number): Reservation[] {
  if (!Array.isArray(value)) return [];
  const rows: Reservation[] = [];
  const candidates: unknown[] = value;
  for (const row of candidates.slice(-limit)) {
    if (
      row !== null &&
      typeof row === "object" &&
      "id" in row &&
      "expires" in row &&
      typeof row.id === "string" &&
      probeReservationId.test(row.id) &&
      typeof row.expires === "number" &&
      row.expires > now &&
      row.expires <= now + lifetime
    )
      rows.push({
        id: row.id,
        expires: row.expires,
        ...("f2" in row && isF2ProbeVariant(row.f2) && { f2: row.f2 }),
      });
  }
  return rows;
}

function remember(db: Connection, key: string, id: string, f2?: F2ProbeVariant): Promise<void> {
  if (!probeReservationId.test(id)) throw new TypeError("invalid probe reservation");
  return write(
    db,
    "diagnostics",
    undefined,
    (tx) => {
      const store = tx.objectStore(STORES.workerDiagnostics);
      onSuccess<unknown>(store.get(key), (value) => {
        const now = Date.now();
        const rows = active(value, now).filter((row) => row.id !== id);
        store.put(
          [
            ...rows.slice(1 - limit),
            { id, expires: now + lifetime, ...(f2 === undefined ? {} : { f2 }) },
          ],
          key,
        );
      });
    },
    AbortSignal.timeout(2000),
  );
}

function reservation(db: Connection, key: string, id: string): Promise<Reservation | null> {
  return transact<Reservation | null>(
    db,
    [STORES.workerDiagnostics],
    "readonly",
    null,
    (tx, done) => {
      onSuccess<unknown>(tx.objectStore(STORES.workerDiagnostics).get(key), (value) => {
        done(active(value, Date.now()).find((row) => row.id === id) ?? null);
      });
    },
    AbortSignal.timeout(750),
  ).catch(() => null);
}

export function rememberAnchorProbe(db: Connection, id: string): Promise<void> {
  return remember(db, anchorKey, id);
}

export async function isAnchorProbe(db: Connection, id: string): Promise<boolean> {
  return (await reservation(db, anchorKey, id)) !== null;
}

export function rememberF2Probe(
  db: Connection,
  id: string,
  variant: F2ProbeVariant,
): Promise<void> {
  return remember(db, f2Key, id, variant);
}

export async function f2ProbeVariant(
  db: Connection,
  id: string,
): Promise<F2ProbeVariant | undefined> {
  return (await reservation(db, f2Key, id))?.f2;
}

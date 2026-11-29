import type { Connection } from "./connection.ts";
import { onSuccess, transact, write } from "./db.ts";
import { STORES } from "./schema.ts";

const key = "notification-probe-v6a";
const limit = 8;
const lifetime = 30 * 60_000;
export const probeReservationId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

interface Reservation {
  id: string;
  expires: number;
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
      rows.push({ id: row.id, expires: row.expires });
  }
  return rows;
}

export function rememberAnchorProbe(db: Connection, id: string): Promise<void> {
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
        store.put([...rows.slice(1 - limit), { id, expires: now + lifetime }], key);
      });
    },
    AbortSignal.timeout(2000),
  );
}

export function isAnchorProbe(db: Connection, id: string): Promise<boolean> {
  return transact(
    db,
    [STORES.workerDiagnostics],
    "readonly",
    false,
    (tx, done) => {
      onSuccess<unknown>(tx.objectStore(STORES.workerDiagnostics).get(key), (value) => {
        done(active(value, Date.now()).some((row) => row.id === id));
      });
    },
    AbortSignal.timeout(750),
  ).catch(() => false);
}

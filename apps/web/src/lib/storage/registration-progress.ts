import { commit, onSuccess, transact, type DbSource } from "./db.ts";
import { parseReservation, RESERVATION } from "./ownership-rows.ts";
import { STORES } from "./schema.ts";
import { writerState } from "./writer-source.ts";

export interface RegistrationProgress {
  v: 1;
  kind: "dkg" | "import";
  name: string;
  ops: { account: string; user: string; signer: string };
  transfer?: { enrollmentId: string };
  enrollments?: { user?: string | undefined; signer?: string | undefined };
}

interface ProgressRow {
  v: 5;
  key: string;
  origin: string;
  migrated: boolean;
  progress: RegistrationProgress;
}

export const PROGRESS = "account-registration";

export class RegistrationProgressConflict extends Error {
  constructor() {
    super("registration progress cannot be verified");
  }
}
const hex32 = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

/** Copy only the public fields accepted by the registration procedure. */
export function parseRegistrationProgress(value: unknown): RegistrationProgress | undefined {
  if (
    !record(value) ||
    value["v"] !== 1 ||
    (value["kind"] !== "dkg" && value["kind"] !== "import") ||
    typeof value["name"] !== "string" ||
    value["name"].length > 64
  )
    return undefined;
  const ops = value["ops"];
  if (
    !record(ops) ||
    !hex32(ops["account"]) ||
    !hex32(ops["user"]) ||
    !hex32(ops["signer"]) ||
    new Set([ops["account"], ops["user"], ops["signer"]]).size !== 3
  )
    return undefined;
  const transfer = value["transfer"];
  const enrollments = value["enrollments"];
  if (transfer !== undefined && (!record(transfer) || !hex32(transfer["enrollmentId"])))
    return undefined;
  if (
    enrollments !== undefined &&
    (!record(enrollments) ||
      (enrollments["user"] !== undefined && !hex32(enrollments["user"])) ||
      (enrollments["signer"] !== undefined && !hex32(enrollments["signer"])))
  )
    return undefined;
  return {
    v: 1,
    kind: value["kind"],
    name: value["name"],
    ops: { account: ops["account"], user: ops["user"], signer: ops["signer"] },
    ...(record(transfer) &&
      hex32(transfer["enrollmentId"]) && { transfer: { enrollmentId: transfer["enrollmentId"] } }),
    ...(record(enrollments) && {
      enrollments: {
        user: hex32(enrollments["user"]) ? enrollments["user"] : undefined,
        signer: hex32(enrollments["signer"]) ? enrollments["signer"] : undefined,
      },
    }),
  };
}

export function progressRow(value: unknown): ProgressRow | undefined {
  if (value === undefined) return undefined;
  if (
    !record(value) ||
    value["v"] !== 5 ||
    !hex32(value["key"]) ||
    typeof value["origin"] !== "string" ||
    typeof value["migrated"] !== "boolean"
  )
    throw new TypeError("invalid registration progress");
  const progress = parseRegistrationProgress(value["progress"]);
  if (progress === undefined) throw new TypeError("invalid registration progress");
  return {
    v: 5,
    key: value["key"],
    origin: value["origin"],
    migrated: value["migrated"],
    progress,
  };
}

export function loadRegistrationProgress(
  db: DbSource,
  origin: string,
  key: string,
): Promise<ProgressRow | undefined> {
  return transact<ProgressRow | undefined>(
    db,
    [STORES.meta],
    "readonly",
    undefined,
    (tx, done, fail) => {
      const meta = tx.objectStore(STORES.meta);
      onSuccess<unknown>(meta.get(PROGRESS), (value) => {
        onSuccess<unknown>(meta.get(RESERVATION), (saved) => {
          try {
            const row = progressRow(value);
            const reservation = parseReservation(saved);
            if (row !== undefined) {
              if (
                row.key !== key ||
                row.origin !== origin ||
                reservation?.kind !== "account" ||
                reservation.key !== key ||
                reservation.origin !== origin ||
                reservation.accountOp !== row.progress.ops.account
              )
                throw new RegistrationProgressConflict();
            } else if (reservation?.accountOp !== undefined) {
              throw new RegistrationProgressConflict();
            }
            done(row);
          } catch {
            fail(new RegistrationProgressConflict());
          }
        });
      });
    },
  );
}

export function storeInitialProgress(
  meta: IDBObjectStore,
  origin: string,
  key: string,
  value: RegistrationProgress,
): void {
  const progress = parseRegistrationProgress(value);
  if (progress === undefined) throw new TypeError("invalid registration progress");
  meta.add({ v: 5, key, origin, migrated: false, progress } satisfies ProgressRow, PROGRESS);
}

// oxlint-disable-next-line eslint/max-lines-per-function -- Validate reservation and progress in the same transaction.
export function saveRegistrationProgress(
  db: DbSource,
  origin: string,
  key: string,
  value: RegistrationProgress,
  adopt = false,
): Promise<void> {
  const progress = parseRegistrationProgress(value);
  if (progress === undefined) throw new TypeError("invalid registration progress");
  return commit(db, "registration-progress", (tx, fail, _advance, current) => {
    if (writerState(db)?.origin !== origin || current?.key !== key) {
      fail(new TypeError("registration progress does not match Writer"));
      return;
    }
    const meta = tx.objectStore(STORES.meta);
    onSuccess<unknown>(meta.get(PROGRESS), (raw) => {
      const old = progressRow(raw);
      if (
        (old === undefined && !adopt) ||
        (old !== undefined &&
          (old.key !== key ||
            old.origin !== origin ||
            old.progress.ops.account !== progress.ops.account))
      ) {
        throw new TypeError("registration progress does not match saved operation");
      }
      onSuccess<unknown>(meta.get(RESERVATION), (saved) => {
        const reservation = parseReservation(saved);
        if (reservation === undefined) {
          if (!adopt) throw new TypeError("registration reservation missing");
          meta.add(
            { v: 5, kind: "account", key, origin, accountOp: progress.ops.account },
            RESERVATION,
          );
        } else if (
          reservation.kind !== "account" ||
          reservation.origin !== origin ||
          reservation.key !== key ||
          (reservation.accountOp !== progress.ops.account &&
            !(adopt && reservation.accountOp === undefined))
        ) {
          throw new TypeError("registration reservation mismatch");
        } else if (reservation.accountOp === undefined) {
          meta.put({ ...reservation, accountOp: progress.ops.account }, RESERVATION);
        }
        meta.put(
          { v: 5, key, origin, migrated: old?.migrated ?? adopt, progress } satisfies ProgressRow,
          PROGRESS,
        );
      });
    });
  });
}

export function deleteRegistrationProgress(meta: IDBObjectStore): void {
  meta.delete(PROGRESS);
}

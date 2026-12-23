import { connectionState } from "./connection-state.ts";
import type { Connection } from "./connection.ts";
import { onSuccess, transact, type DbSource } from "./db.ts";
import { parseReservation, readCurrent, RESERVATION } from "./ownership-rows.ts";
import { readPairingIdentity, type PairingIdentity } from "./pairing.ts";
import { isDeviceAccountRecord, row } from "./records.ts";
import { readRecoveryReservation } from "./recipient-reservation.ts";
import { STORES } from "./schema.ts";
import { backingConnection } from "./writer-source.ts";
import { either } from "../worker/transport.ts";

export interface CurrentDeviceRef {
  readonly origin: string;
  readonly key: string;
  readonly revision: number;
  readonly account: string | undefined;
  readonly reserved: boolean;
  readonly revokedAccount?: string;
}

interface ReferenceState {
  db: Connection;
  lifetime: AbortSignal;
  reservation: ReturnType<typeof parseReservation>;
}

const issued = new WeakMap<CurrentDeviceRef, ReferenceState>();
export const currentStores = [STORES.meta, STORES.deviceAccounts, STORES.deviceKeys] as const;

export function revokedKey(origin: string, key: string): string {
  return `device-revoked:${origin}:${key}`;
}

export function revokedPairKey(pair: string): string {
  return `pair-revoked:${pair}`;
}

export function reservedDevice(ref: CurrentDeviceRef): boolean {
  return issued.has(ref) && ref.reserved;
}

export function currentReservation(ref: CurrentDeviceRef): ReferenceState["reservation"] {
  return issued.get(ref)?.reservation;
}

function observe(
  tx: IDBTransaction,
  origin: string,
  visit: (ref: CurrentDeviceRef, reservation: ReferenceState["reservation"]) => void,
): void {
  const meta = tx.objectStore(STORES.meta);
  readCurrent(meta, ({ key, revision }) => {
    if (key === null) return;
    onSuccess<unknown>(meta.get(RESERVATION), (raw) => {
      const reservation = parseReservation(raw);
      if (reservation && (reservation.key !== key || reservation.origin !== origin)) return;
      onSuccess<unknown>(tx.objectStore(STORES.deviceAccounts).get(key), (value) => {
        const binding = row(value, isDeviceAccountRecord, "device account");
        if (binding !== undefined && binding.publicKey !== key) return;
        onSuccess<unknown>(meta.get(revokedKey(origin, key)), (marker) => {
          let revokedAccount: string | undefined;
          if (marker !== undefined) {
            if (
              marker === null ||
              typeof marker !== "object" ||
              !("account" in marker) ||
              typeof marker.account !== "string"
            )
              throw new TypeError("invalid revocation marker");
            revokedAccount = marker.account;
          }
          const describe = (reserved: boolean): void => {
            visit(
              {
                origin,
                key,
                revision,
                account: binding?.accountId,
                reserved,
                ...(revokedAccount === undefined ? {} : { revokedAccount }),
              },
              reservation,
            );
          };
          if (reservation !== undefined) describe(true);
          else if (binding === undefined && revision === 0)
            readRecoveryReservation(tx, origin, { key, revision }, undefined, (proof) => {
              describe(proof === "migrated");
            });
          else describe(false);
        });
      });
    });
  });
}

/** Capture the selection before starting work that may await I/O. */
export function observeCurrentDevice(
  source: DbSource,
  origin: string,
  expected?: { key?: string; account?: string },
  signal?: AbortSignal,
): Promise<CurrentDeviceRef | undefined> {
  return captureCurrent(source, origin, expected, signal, (_tx, ref, done) => {
    done(ref);
  });
}

/** The same transaction couples the identity to the revision and binding that authorize its use. */
export function observeCurrentPairing(
  source: DbSource,
  origin: string,
  expected?: { key?: string; account?: string },
  signal?: AbortSignal,
): Promise<{ current: CurrentDeviceRef; identity: PairingIdentity | undefined } | undefined> {
  return captureCurrent(source, origin, expected, signal, (tx, current, done) => {
    readPairingIdentity(tx, origin, current.key, (identity) => {
      done({ current, identity });
    });
  });
}

function captureCurrent<T>(
  source: DbSource,
  origin: string,
  expected: { key?: string; account?: string } | undefined,
  signal: AbortSignal | undefined,
  capture: (tx: IDBTransaction, ref: CurrentDeviceRef, done: (result: T) => void) => void,
): Promise<T | undefined> {
  const db = backingConnection(source);
  const lifetime = connectionState(db).lifetime();
  return transact<T | undefined>(
    source,
    currentStores,
    "readonly",
    undefined,
    (tx, done) => {
      observe(tx, origin, (ref, reservation) => {
        if (expected?.key !== undefined && expected.key !== ref.key) return;
        if (expected?.account !== undefined && expected.account !== ref.account) return;
        const frozen = Object.freeze(ref);
        issued.set(frozen, { db, lifetime, reservation });
        capture(tx, frozen, done);
      });
    },
    signal === undefined ? lifetime : either(lifetime, signal),
  );
}

export function sameCurrentDevice(
  tx: IDBTransaction,
  source: DbSource,
  ref: CurrentDeviceRef,
  visit: () => void,
  includeRevoked = false,
): void {
  const state = issued.get(ref);
  if (state === undefined || state.db !== backingConnection(source))
    throw new TypeError("invalid current device reference");
  if (state.lifetime.aborted) return;
  observe(tx, ref.origin, (actual, reservation) => {
    if (
      ref.key !== actual.key ||
      ref.revision !== actual.revision ||
      ref.account !== actual.account ||
      ref.reserved !== actual.reserved ||
      ref.revokedAccount !== actual.revokedAccount ||
      reservation?.kind !== state.reservation?.kind ||
      reservation?.accountOp !== state.reservation?.accountOp
    )
      return;
    if (includeRevoked || actual.revokedAccount === undefined) visit();
  });
}

/**
 * Whether the one thing that happened to `ref` since it was observed is its revocation for `account`: the same key and
 * binding, one revision later. A replacement or anything else that moved the revision is not that.
 */
export function revokedSince(
  tx: IDBTransaction,
  source: DbSource,
  ref: CurrentDeviceRef,
  account: string,
  visit: () => void,
): void {
  const state = issued.get(ref);
  if (state?.db !== backingConnection(source) || state.lifetime.aborted) return;
  observe(tx, ref.origin, (actual) => {
    if (
      ref.revokedAccount === undefined &&
      actual.revokedAccount === account &&
      actual.key === ref.key &&
      actual.account === ref.account &&
      actual.revision === ref.revision + 1
    )
      visit();
  });
}

export function sameActiveDevice(
  tx: IDBTransaction,
  source: DbSource,
  ref: CurrentDeviceRef,
  visit: () => void,
): void {
  if (ref.account === undefined) return;
  const tombstone = [ref.origin, ref.account, ref.key, "revoked"];
  sameCurrentDevice(tx, source, ref, () => {
    onSuccess(tx.objectStore(STORES.permissionLog).count(tombstone), (count) => {
      if (count === 0) visit();
    });
  });
}

export function isCurrentDeviceRevoked(source: DbSource, ref: CurrentDeviceRef): Promise<boolean> {
  return transact(source, currentStores, "readonly", false, (tx, done) => {
    sameCurrentDevice(
      tx,
      source,
      ref,
      () => {
        done(ref.revokedAccount !== undefined);
      },
      true,
    );
  });
}

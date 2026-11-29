import { assertHex32, sameBytes } from "./bytes.ts";
import { commit, onSuccess, transact, type DbSource } from "./db.ts";
import { RESERVATION } from "./ownership-rows.ts";
import { deleteRegistrationProgress } from "./registration-progress.ts";
import { writerState } from "./writer-source.ts";
import { STORES } from "./schema.ts";

interface PairingPair {
  enrollmentId: string;
  pairId: string;
  groupKey: string;
}

export interface PairingIdentity {
  accountId: string;
  senderKey: string;
  anchor: Uint8Array;
  user: PairingPair;
  signer: PairingPair;
}

export function pairingKey(origin: string, deviceKey: string): string {
  assertHex32(deviceKey, "device key");
  return `pairing:${origin}:${deviceKey}`;
}

function hex32(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
}

function isPair(value: unknown): value is PairingPair {
  return (
    value !== null &&
    typeof value === "object" &&
    "enrollmentId" in value &&
    hex32(value.enrollmentId) &&
    "pairId" in value &&
    hex32(value.pairId) &&
    "groupKey" in value &&
    hex32(value.groupKey)
  );
}

export function isIdentity(value: unknown): value is PairingIdentity {
  return (
    value !== null &&
    typeof value === "object" &&
    "accountId" in value &&
    hex32(value.accountId) &&
    "senderKey" in value &&
    hex32(value.senderKey) &&
    "anchor" in value &&
    value.anchor instanceof Uint8Array &&
    value.anchor.length > 0 &&
    "user" in value &&
    isPair(value.user) &&
    "signer" in value &&
    isPair(value.signer)
  );
}

export function savePairingIdentity(
  source: DbSource,
  origin: string,
  deviceKey: string,
  identity: PairingIdentity,
): Promise<void> {
  const id = pairingKey(origin, deviceKey);
  if (!isIdentity(identity)) throw new TypeError("invalid pairing identity");
  return commit(source, "pairing", (tx, fail, advance, current) => {
    if (current?.key !== deviceKey || writerState(source)?.origin !== origin) {
      fail(new Error("pairing identity does not match current registration"));
      return;
    }
    const meta = tx.objectStore(STORES.meta);
    onSuccess<unknown>(meta.get(id), (value) => {
      if (value !== undefined && !isIdentity(value))
        throw new TypeError("invalid pairing identity");
      if (
        value !== undefined &&
        value.accountId === identity.accountId &&
        value.senderKey === identity.senderKey &&
        sameBytes(value.anchor, identity.anchor) &&
        value.user.pairId === identity.user.pairId &&
        value.signer.pairId === identity.signer.pairId
      )
        return;
      meta.put(identity, id);
      advance(deviceKey);
    });
  });
}

export function loadPairingIdentity(
  source: DbSource,
  origin: string,
  deviceKey: string,
): Promise<PairingIdentity | undefined> {
  return transact<PairingIdentity | undefined>(
    source,
    [STORES.meta],
    "readonly",
    undefined,
    (tx, done) => {
      readPairingIdentity(tx, origin, deviceKey, done);
    },
  );
}

export function readPairingIdentity(
  tx: IDBTransaction,
  origin: string,
  deviceKey: string,
  done: (identity: PairingIdentity | undefined) => void,
): void {
  const request: IDBRequest<unknown> = tx
    .objectStore(STORES.meta)
    .get(pairingKey(origin, deviceKey));
  onSuccess(request, (value) => {
    if (value === undefined || isIdentity(value)) done(value);
    else throw new Error("invalid pairing identity");
  });
}

export function clearPairingIdentity(
  source: DbSource,
  origin: string,
  deviceKey: string,
): Promise<void> {
  const id = pairingKey(origin, deviceKey);
  return commit(source, "pairing", (tx, fail, advance, current) => {
    if (current?.key !== deviceKey || writerState(source)?.origin !== origin) {
      fail(new Error("pairing identity does not match current registration"));
      return;
    }
    const meta = tx.objectStore(STORES.meta);
    onSuccess(meta.count(id), (count) => {
      if (count !== 0) {
        meta.delete(id);
        advance(deviceKey);
      }
    });
  });
}

export function completeRegistration(
  source: DbSource,
  origin: string,
  deviceKey: string,
): Promise<void> {
  return commit(source, "pairing", (tx, fail, advance, current) => {
    if (current?.key !== deviceKey || writerState(source)?.origin !== origin) {
      fail(new Error("registration does not match current device"));
      return;
    }
    const meta = tx.objectStore(STORES.meta);
    onSuccess(meta.count(pairingKey(origin, deviceKey)), (identity) => {
      if (identity === 0) {
        fail(new Error("pairing identity missing"));
        return;
      }
      onSuccess(meta.count(RESERVATION), (reservation) => {
        if (reservation === 0) return;
        meta.delete(RESERVATION);
        if (writerState(source)?.kind === "account") deleteRegistrationProgress(meta);
        advance(deviceKey);
      });
    });
  });
}

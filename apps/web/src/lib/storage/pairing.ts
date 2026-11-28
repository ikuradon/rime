import { assertHex32 } from "./bytes.ts";
import { onSuccess, transact, type DbSource } from "./db.ts";
import { guardedCommit, type Writer } from "./gateway.ts";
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

function key(origin: string, deviceKey: string): string {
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

function isIdentity(value: unknown): value is PairingIdentity {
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
  writer: Writer,
  origin: string,
  deviceKey: string,
  identity: PairingIdentity,
): Promise<void> {
  const id = key(origin, deviceKey);
  return guardedCommit(writer, [STORES.meta], (w) => {
    w.write(STORES.meta, identity, id);
  });
}

export function loadPairingIdentity(
  source: DbSource,
  origin: string,
  deviceKey: string,
): Promise<PairingIdentity | undefined> {
  const id = key(origin, deviceKey);
  return transact<PairingIdentity | undefined>(
    source,
    [STORES.meta],
    "readonly",
    undefined,
    (tx, done, fail) => {
      const request: IDBRequest<unknown> = tx.objectStore(STORES.meta).get(id);
      onSuccess(request, (value) => {
        if (isIdentity(value)) done(value);
        else if (value !== undefined) fail(new Error("invalid pairing identity"));
      });
    },
  );
}

export function clearPairingIdentity(
  writer: Writer,
  origin: string,
  deviceKey: string,
): Promise<void> {
  const id = key(origin, deviceKey);
  return guardedCommit(writer, [STORES.meta], (w) => {
    w.remove(STORES.meta, id);
  });
}

/**
 * The IndexedDB layout of the device (docs/architecture.md, chapter 3).
 *
 * Secrets (shares, device keys) are stored in the clear on purpose: on iOS the
 * WebCrypto keys are unusable while the phone is locked, and a push must be
 * able to sign then. Every `Uint8Array` below is the output of a wasm
 * `export()`; the web app never looks inside.
 */

export const DB_NAME = "rime";

/**
 * Bump this and add a `if (oldVersion < N)` step in `upgrade` to change the
 * layout. An upgrade step may create stores and indexes; it must never delete
 * or re-create `shares`, `device_keys`, `enrollments` or `quarantine`.
 */
export const SCHEMA_VERSION = 4;

export const STORES = {
  /** key = `PairId` hex, value = `ShareRecord`. */
  shares: "shares",
  /** key = the device key's public key hex, value = `DeviceKeyRecord`. */
  deviceKeys: "device_keys",
  /** key = the device key's public key hex, value = `DeviceAccountRecord` (written after the account exists). */
  deviceAccounts: "device_accounts",
  /** key = enrollment id hex, value = `EnrollmentRecord`. */
  enrollments: "enrollments",
  /** key = `[accountId, verifyingShare]`, value = `KnownShareRecord`. Append only. */
  knownShares: "known_shares",
  /** key = `op_id` hex, value = `OpRecord`. */
  ops: "ops",
  /** key = auto increment, value = `QuarantineRecord`. Never deleted by the app. */
  quarantine: "quarantine",
  /** key = a fixed name, value = whatever that row says (see `META_KEYS`). */
  meta: "meta",
  /** key = [server, account, device, row kind]; verified plaintext and rotation drafts. */
  permissionLog: "permission_log",
  /** key = [account, job]; short-lived approval messages and the decision for that attempt. */
  approvalMailbox: "approval_mailbox",
  /** A bounded ring of service worker lifecycle events. */
  workerDiagnostics: "worker_diagnostics",
} as const;

export type StoreName = (typeof STORES)[keyof typeof STORES];

/**
 * The stores the pairing and account state lives in. A write to one of them goes through the
 * write gateway (`gateway.ts`), which checks who owns the profile's pairing and which generation
 * is open inside the same transaction. `db.ts` refuses a readwrite transaction on these names
 * (a type error), so there is no other way to write them.
 */
export const GUARDED_STORES = [
  STORES.shares,
  STORES.deviceKeys,
  STORES.deviceAccounts,
  STORES.enrollments,
  STORES.knownShares,
  STORES.ops,
  STORES.quarantine,
  STORES.meta,
] as const;

export type GuardedStoreName = (typeof GUARDED_STORES)[number];
/** The stores that other parts of the app (sync, the service worker, observability) own. */
export type FreeStoreName = Exclude<StoreName, GuardedStoreName>;

export const META_KEYS = {
  /** The public key hex of the device key this browser currently acts as. */
  currentDeviceKey: "current_device_key",
} as const;

export interface ShareRecord {
  pairId: string;
  /** `PairShare::export_secret`. */
  bytes: Uint8Array;
  writtenAt: number;
}

export interface DeviceKeyRecord {
  publicKey: string;
  /** `DeviceKey.export()`. */
  bytes: Uint8Array;
  createdAt: number;
}

export interface DeviceAccountRecord {
  publicKey: string;
  accountId: string;
  boundAt: number;
}

export interface EnrollmentRecord {
  enrollmentId: string;
  /** D1's contribution for the server, fixed before it is first sent. */
  forServer: Uint8Array;
  /** D1's contribution for the new device. */
  forNewDevice: Uint8Array;
  /** The sealed bundle for the new device, once it exists. Fixed once set. */
  envelope: Uint8Array | null;
  createdAt: number;
}

export interface KnownShareRecord {
  accountId: string;
  /** A device verifying share (Hex33). */
  verifyingShare: string;
  recordedAt: number;
}

export interface OpRecord {
  opId: string;
  /** What the operation is (free text for the caller, e.g. "create_account"). */
  kind: string;
  /** Anything the caller needs to re-send the same request (e.g. a body hash). */
  detail: Uint8Array | null;
  createdAt: number;
}

export type QuarantineReason = "unreadable" | "mismatch" | "other";

export interface QuarantineRecord {
  id?: number;
  pairId: string;
  /** The exact bytes that were in the slot. A later fix may still open them. */
  bytes: Uint8Array;
  reason: QuarantineReason;
  quarantinedAt: number;
}

/** Creates missing stores and removes request bodies written by the draft v1 client. */
export function upgrade(db: IDBDatabase, transaction: IDBTransaction, oldVersion: number): void {
  const ensure = (name: StoreName, options?: IDBObjectStoreParameters): void => {
    if (!db.objectStoreNames.contains(name)) {
      db.createObjectStore(name, options);
    }
  };
  if (oldVersion < 1) {
    ensure(STORES.shares);
    ensure(STORES.deviceKeys);
    ensure(STORES.deviceAccounts);
    ensure(STORES.enrollments);
    ensure(STORES.knownShares, { keyPath: ["accountId", "verifyingShare"] });
    ensure(STORES.ops);
    ensure(STORES.quarantine, { keyPath: "id", autoIncrement: true });
    ensure(STORES.meta);
  }
  if (oldVersion === 1 && db.version >= 2)
    discardPrivateRequests(transaction.objectStore(STORES.ops));
  if (oldVersion < 3 && db.version >= 3) ensure(STORES.permissionLog);
  if (oldVersion < 4 && db.version >= 4) {
    ensure(STORES.approvalMailbox);
    transaction.objectStore(STORES.approvalMailbox).createIndex("expires", "expiresAt");
    ensure(STORES.workerDiagnostics);
  }
}

function discardPrivateRequests(store: IDBObjectStore): void {
  const cursor = store.openCursor();
  const decoder = new TextDecoder();
  cursor.addEventListener("success", () => {
    const row = cursor.result;
    if (!row) return;
    const value: unknown = row.value;
    if (
      value !== null &&
      typeof value === "object" &&
      "detail" in value &&
      value.detail instanceof Uint8Array &&
      "kind" in value &&
      typeof value.kind === "string" &&
      wasPrivateRequest(value.kind, decoder.decode(value.detail))
    ) {
      row.delete();
    }
    row.continue();
  });
}

function wasPrivateRequest(kind: string, detail: string): boolean {
  if (/ POST (?:\/v1\/accounts|\/v1\/enrollments\/[0-9a-f]{64}\/takeover)$/u.test(kind))
    return true;
  if (!/ POST \/v1\/enrollments\/[0-9a-f]{64}\/messages$/u.test(kind)) return false;
  // The draft client serialized these tags first. No protocol data leaves the upgrade.
  return /^\{"step":"(?:dkg_round2|import_shares|reshare_contribution)"/u.test(detail);
}

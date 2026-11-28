export { Connection, type ConnectionOptions } from "./connection.ts";
export { SchemaOutdatedError } from "./schema-errors.ts";
export { transact, type DbSource } from "./db.ts";
export {
  GateClosedError,
  guardedCommit,
  guardedTransact,
  PairingLease,
  standaloneWriter,
  Writer,
  type GateFailure,
  type GuardedTx,
  type StandaloneReason,
} from "./gateway.ts";
export {
  accountOfDeviceKey,
  bindDeviceKeyToAccount,
  currentDevicePublicKey,
  DeviceKeyConflictError,
  loadCurrentDeviceKey,
  saveDeviceKey,
  type StoredDeviceKey,
} from "./device-keys.ts";
export {
  deleteEnrollment,
  loadEnrollment,
  saveEnrollmentContribution,
  saveEnrollmentEnvelope,
  saveEnrollmentSealed,
} from "./enrollments.ts";
export { appendKnownShare, listKnownShares } from "./known-shares.ts";
export { completeOp, listOps, loadOp, saveOp } from "./ops.ts";
export {
  clearPairingIdentity,
  loadPairingIdentity,
  savePairingIdentity,
  type PairingIdentity,
} from "./pairing.ts";
export {
  beginTrial,
  closeTrial,
  isSid,
  listStartRecords,
  loadSasBudget,
  loadTrial,
  loadUsedSids,
  PairingStartError,
  saveStartRecord,
  SAS_START_LIMIT,
  SAS_START_WINDOW_MS,
  updateStartRecord,
  type BeginInput,
  type PairingRole,
  type PairingStartCode,
  type StartRecord,
  type TrialMode,
  type TrialRecord,
} from "./pairing-trials.ts";
export { requestPersistentStorage, type PersistentStorage } from "./persist.ts";
export { applyRevocationNotice, type RevocationOutcome, type VerifySlot } from "./revocation.ts";
export { DB_NAME, GUARDED_STORES, SCHEMA_VERSION, STORES } from "./schema.ts";
export type {
  DeviceAccountRecord,
  DeviceKeyRecord,
  EnrollmentRecord,
  KnownShareRecord,
  OpRecord,
  QuarantineReason,
  QuarantineRecord,
  ShareRecord,
} from "./schema.ts";
export {
  createShareStore,
  deleteRemnantIfUnchanged,
  listQuarantine,
  quarantineShare,
  readShare,
  ShareSlotOccupiedError,
  writeShare,
  type JsShareStore,
} from "./share-store.ts";

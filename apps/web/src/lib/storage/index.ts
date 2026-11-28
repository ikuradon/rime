export { Connection, type ConnectionOptions } from "./connection.ts";
export { SchemaOutdatedError } from "./schema-errors.ts";
export type { DbSource } from "./db.ts";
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
} from "./enrollments.ts";
export { appendKnownShare, listKnownShares } from "./known-shares.ts";
export { completeOp, listOps, loadOp, saveOp } from "./ops.ts";
export {
  clearPairingIdentity,
  loadPairingIdentity,
  savePairingIdentity,
  type PairingIdentity,
} from "./pairing.ts";
export { requestPersistentStorage, type PersistentStorage } from "./persist.ts";
export { applyRevocationNotice, type RevocationOutcome, type VerifySlot } from "./revocation.ts";
export { DB_NAME, SCHEMA_VERSION, STORES } from "./schema.ts";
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
export {
  type VerifiedEntry,
  type LocalLog,
  type Candidate,
  type CandidateLog,
  type PermissionLogScope,
  forgetPermissionLog,
  LogStore,
} from "./permission-store.ts";
export { reserveLocalSignature } from "./auto-sign.ts";
export {
  BrowserSlotsFull,
  failure,
  getRecoveryState,
  type RecoveryBrowserStateKey,
  saveRecoveryState,
  removeRecoveryState,
} from "./recovery-state.ts";
export { type ApprovalIds, MAILBOX_IO_MS, ApprovalMailbox } from "./approval-mailbox.ts";
export {
  SHARED_APPROVAL_CHANNEL,
  type SharedApprovalRow,
  sharedHint,
  SharedMailbox,
} from "./shared-mailbox.ts";
export {
  type CleanupIntent,
  NotificationMailbox,
  notificationSettings,
} from "./notification-mailbox.ts";
export {
  type WorkerEvent,
  type LocalEvent,
  type Diagnostic,
  DIAGNOSTIC_LIMIT,
  WorkerDiagnostics,
} from "./diagnostics.ts";

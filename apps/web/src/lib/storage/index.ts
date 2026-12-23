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
  finishOfferedReshare,
  loadEnrollment,
  saveEnrollmentContribution,
} from "./enrollments.ts";
export { appendKnownShare, listKnownShares, recordKnownShares } from "./known-shares.ts";
export { completeOp, listOps, loadOp, saveOp } from "./ops.ts";
export {
  clearPairingIdentity,
  completeRegistration,
  loadPairingIdentity,
  savePairingIdentity,
  type PairingIdentity,
} from "./pairing.ts";
export { requestPersistentStorage, type PersistentStorage } from "./persist.ts";
export { clientMarkStore, type ClientMarkRow } from "./client-marks.ts";
export {
  applyRevocationNotice,
  applyRevokedPairs,
  type RevocationOutcome,
  type VerifySlot,
} from "./revocation.ts";
export {
  observeCurrentDevice,
  observeCurrentPairing,
  isCurrentDeviceRevoked,
  type CurrentDeviceRef,
} from "./current-device.ts";
export { answerRecovery, recoveryFollowup, type RecoveryFollowup } from "./recovery-followup.ts";
export { withJobWriter, fenceJob, type JobWriter } from "./job-writer.ts";
export { jobTakenOver } from "./job-takeover.ts";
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
  createQrShareStore,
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
  type NotificationSettings,
  saveNotificationSetting,
} from "./notification-mailbox.ts";
export { diagnosticUuid, type DiagnosticFields } from "./diagnostic-fields.ts";
export {
  type WorkerEvent,
  type LocalEvent,
  type DiagnosticEventFor,
  type Diagnostic,
  DIAGNOSTIC_LIMIT,
  isKept,
  KEPT_LIMIT,
  WorkerDiagnostics,
} from "./diagnostics.ts";
export {
  acquireRegistration,
  isQrCleanupWriter,
  duringRegistration,
  RegistrationBusy,
  registrationSignal,
  type RegistrationLease,
} from "./ownership.ts";
export { checkRegistration } from "./db.ts";
export {
  beginSasEnrollment,
  isSid,
  recordSasPublishing,
  recordNewSasStart,
  recordSasStart,
  SasStartRejected,
} from "./sas-trials.ts";
export { loadRecipientReservation, type RecipientReservation } from "./recipient-reservation.ts";
export {
  canCancelRegistration,
  cancellationEnrollmentIds,
  completeRegistrationCancellation,
  discardRejectedAccountOp,
  inspectRegistrationCancellation,
} from "./registration-cancel.ts";
export {
  limitRegistration,
  QR_LIFETIME_MS,
  setRecipientDeadline,
  type Writer,
} from "./writer-source.ts";
export {
  loadRegistrationProgress,
  parseRegistrationProgress,
  RegistrationProgressConflict,
  saveRegistrationProgress,
  type RegistrationProgress,
} from "./registration-progress.ts";
export {
  acceptQrTime,
  readQrRecords,
  qrStartWindow,
  recordQr,
  settleQrRecord,
  type QrRecord,
  type QrScope,
} from "./qr-trials.ts";
export {
  activeOutboundDevice,
  deleteSettledOutboundResults,
  outboundResults,
  saveOutboundResult,
  type OutboundReservation,
  type OutboundResultRow,
  type OutboundSessionStatus,
} from "./outbound-result.ts";
export {
  clearClosedQrCandidate,
  clearQrProbes,
  finishQrPairing,
  retainQrCandidate,
  saveQrCandidate,
  saveQrProbe,
} from "./qr-pairing.ts";
export { pruneQrHistory } from "./qr-history.ts";

export {
  F2_PROBE_DELAYS_MS,
  f2ProbeVariant,
  isAnchorProbe,
  isF2ProbeVariant,
  probeReservationId,
  rememberAnchorProbe,
  rememberF2Probe,
  type F2ProbeVariant,
} from "./notification-probe.ts";
export type { DiagnosticProbeVariant } from "./diagnostics.ts";
export {
  failureReason,
  type DiagnosticFailureDetails,
  type DiagnosticFailureSummary,
} from "./diagnostic-failures.ts";
export { buildId } from "./build-id.ts";
export { startWriteMarks, type MarkContext } from "./write-marks.ts";
export { startAbortRows } from "./abort-rows.ts";
export { loadWriteMarks, sortWriteMarks, type WriteMark } from "./write-mark-records.ts";
export {
  INTERACTIVE_STORAGE_MS,
  isStorageStalled,
  settleOnStall,
  StorageStalledError,
} from "./stall.ts";
export {
  readStallJournal,
  startStallJournal,
  stallRow,
  type StallJournalEntry,
} from "./stall-journal.ts";
export { hiddenPageRows, startHiddenPages } from "./hidden-pages.ts";
export {
  describePending,
  pendingField,
  transactionCensus,
  type PendingTransaction,
  type TransactionCensus,
} from "./transaction-census.ts";
export { MAIN_DB_PROBE_KEY, probeMainDatabase, type MainDbProbe } from "./main-db-probe.ts";

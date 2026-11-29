import { devices, RecipientEnrollment, type DeviceKey } from "../account/index.ts";
import { QrChecking, settleRecipient } from "../account/qr-cleanup.ts";
import { cancelEnrollment } from "../account/initial.ts";
import {
  closeQrUser,
  probeQrUser,
  requireQrEvidence,
  confirmQrCompletion,
  verifyQrUser,
} from "../account/qr-pin.ts";
import type { RegistrationCancellationResult } from "../account/cancel-registration.ts";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import {
  canCancelRegistration,
  cancellationEnrollmentIds,
  clearQrProbes,
  listOps,
  completeRegistrationCancellation,
  currentDevicePublicKey,
  inspectRegistrationCancellation,
  limitRegistration,
  loadPairingIdentity,
  retainQrCandidate,
  pruneQrHistory,
  type PairingIdentity,
  type QrScope,
  type RegistrationLease,
  type Writer,
} from "../storage/index.ts";
import type { Runtime } from "./runtime.ts";
import { withCleanupKey } from "./qr-cleanup-key.ts";

export async function cleanupRecipient(
  rt: Runtime,
  writer: Writer,
  receiving: boolean,
  closed?: PairingIdentity,
) {
  const key = await currentDevicePublicKey(writer);
  if (key === null) return;
  const scope = { origin: rt.origin, key };
  const candidate = await loadPairingIdentity(writer, rt.origin, key);
  if (candidate !== undefined) await clearQrProbes(writer, scope, candidate, await listOps(writer));
  if (!receiving) return;
  await withCleanupKey(rt, writer, scope, async (api) => {
    if (closed !== undefined) await closeQrUser(rt.wasm, writer, scope, closed);
    await settleRecipient(
      rt.wasm,
      writer,
      api,
      scope,
      false,
      closed === undefined ? candidate?.user.enrollmentId : undefined,
    );
  });
}

// oxlint-disable-next-line eslint/max-lines-per-function -- One lease checks completion or selects a new QR session.
export async function newAttempt(
  rt: Runtime,
  api: ApiClient,
  key: DeviceKey,
  resuming: boolean,
  lease: RegistrationLease,
  serverTime: number,
): Promise<RecipientEnrollment | null> {
  const { writer } = lease;
  const fresh = (): RecipientEnrollment =>
    new RecipientEnrollment(rt.wasm, writer, api, key, "browser");
  if (!resuming) return fresh();
  const checkedApi = api.withSignal(AbortSignal.timeout(20_000));
  const list = await devices(checkedApi).catch((error: unknown) => {
    if (error instanceof ApiFailure && ["unauthorized", "forbidden"].includes(error.code))
      return null;
    throw error;
  });
  const scope = { origin: rt.origin, key: key.publicKey };
  const identity = await loadPairingIdentity(writer, scope.origin, scope.key);
  if (
    list?.devices.some(
      (device) => device.device_key === key.publicKey && device.state === "active",
    ) === true
  ) {
    if (identity?.qr !== undefined && list !== null) {
      await confirmQrCompletion(rt.wasm, writer, scope, identity, list);
    }
    await pruneQrHistory(writer, scope, serverTime);
    return null;
  }
  const retained = await reconcileRecipient(rt, writer, checkedApi, scope, identity);
  await pruneQrHistory(
    writer,
    scope,
    serverTime,
    retained === undefined
      ? {}
      : {
          enrollments: [retained.user.enrollmentId, retained.signer.enrollmentId],
        },
  );
  if (retained === undefined) return fresh();
  const pin = await verifyQrUser(rt.wasm, writer, key, retained);
  let candidate;
  try {
    candidate = await retainQrCandidate(writer, scope, retained);
  } catch (error) {
    pin.free();
    throw error;
  }
  return new RecipientEnrollment(rt.wasm, writer, api, key, "browser", { candidate, pin });
}

async function reconcileRecipient(
  rt: Runtime,
  writer: Writer,
  api: ApiClient,
  scope: QrScope,
  candidate: PairingIdentity | undefined,
): Promise<PairingIdentity | undefined> {
  if (candidate === undefined) {
    await settleRecipient(rt.wasm, writer, api, scope, true);
    return undefined;
  }
  await requireQrEvidence(writer, scope, candidate);
  let status = await probeQrUser(writer, api, scope, candidate);
  if (status === "pending" && candidate.qr?.retained !== true) {
    await cancelEnrollment(api, candidate.user.enrollmentId).catch((error: unknown) => {
      if (
        !(error instanceof ApiFailure) ||
        !["not_found", "enrollment_closed", "conflict"].includes(error.code)
      )
        throw error;
    });
    status = await probeQrUser(writer, api, scope, candidate);
  }
  if (status === "pending") throw new QrChecking("saved");
  if (status === "closed") await closeQrUser(rt.wasm, writer, scope, candidate);
  await settleRecipient(rt.wasm, writer, api, scope, true, candidate.user.enrollmentId);
  return status === "active" ? candidate : undefined;
}

export async function cancelQrJoin(
  rt: Runtime,
  writer: Writer,
  api: ApiClient,
  key: string,
): Promise<RegistrationCancellationResult> {
  limitRegistration(writer, 20_000);
  const scope = { origin: rt.origin, key };
  try {
    await api.server();
    const identity = await loadPairingIdentity(writer, scope.origin, scope.key);
    if (
      identity !== undefined &&
      (await reconcileRecipient(rt, writer, api, scope, identity)) !== undefined
    )
      throw new QrChecking("saved");
    const state = await settleRecipient(rt.wasm, writer, api, scope, true);
    const before = await inspectRegistrationCancellation(writer);
    if (before === null) return "checking";
    // An unrecognized key with no QR history can be discarded if it was never bound.
    if (state === "unknown" && before.account !== undefined) return "checking";
    const ids = cancellationEnrollmentIds(before);
    if (!canCancelRegistration(before, ids)) return "checking";
    if ((await settleRecipient(rt.wasm, writer, api, scope, true)) !== state) return "checking";
    return (await completeRegistrationCancellation(writer, before, ids)) ? "cancelled" : "checking";
  } catch (error) {
    if (error instanceof QrChecking) throw error;
    if (error instanceof ApiFailure || (error instanceof Error && error.name === "AbortError"))
      return "checking";
    throw error;
  }
}

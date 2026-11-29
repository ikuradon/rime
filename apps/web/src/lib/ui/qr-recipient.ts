import { devices, RecipientEnrollment, type DeviceKey } from "../account/index.ts";
import { QrChecking, settleRecipient } from "../account/qr-cleanup.ts";
import type { RegistrationCancellationResult } from "../account/cancel-registration.ts";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import {
  canCancelRegistration,
  cancellationEnrollmentIds,
  clearPairingIdentity,
  completeRegistrationCancellation,
  currentDevicePublicKey,
  inspectRegistrationCancellation,
  limitRegistration,
  loadPairingIdentity,
  readQrRecords,
  type QrScope,
  type RegistrationLease,
  type Writer,
} from "../storage/index.ts";
import type { Runtime } from "./runtime.ts";
import { ignoreChecking, withCleanupKey } from "./qr-cleanup-key.ts";

export async function cleanupRecipient(rt: Runtime, writer: Writer) {
  const key = await currentDevicePublicKey(writer);
  if (key === null) return;
  const scope = { origin: rt.origin, key };
  await withCleanupKey(rt, writer, scope, async (api) => {
    await settleRecipient(rt.wasm, writer, api, scope, false).catch(ignoreChecking);
  });
}

export async function newAttempt(
  rt: Runtime,
  api: ApiClient,
  key: DeviceKey,
  resuming: boolean,
  lease: RegistrationLease,
): Promise<RecipientEnrollment | null> {
  const fresh = (): RecipientEnrollment =>
    new RecipientEnrollment(rt.wasm, lease.writer, api, key, "browser");
  if (!resuming) return fresh();
  const checkedApi = api.withSignal(AbortSignal.timeout(20_000));
  const list = await devices(checkedApi).catch((error: unknown) => {
    if (error instanceof ApiFailure && ["unauthorized", "forbidden"].includes(error.code))
      return null;
    throw error;
  });
  if (
    list?.devices.some(
      (device) => device.device_key === key.publicKey && device.state === "active",
    ) === true
  )
    return null;
  const scope = { origin: rt.origin, key: key.publicKey };
  await settleRecipient(rt.wasm, lease.writer, checkedApi, scope, true);
  const identity = await loadPairingIdentity(lease.writer, rt.origin, key.publicKey);
  if (identity !== undefined) {
    await requireClosedIdentity(lease.writer, scope, identity);
    await clearPairingIdentity(lease.writer, rt.origin, key.publicKey);
  }
  return fresh();
}

async function requireClosedIdentity(
  writer: Writer,
  scope: QrScope,
  identity: NonNullable<Awaited<ReturnType<typeof loadPairingIdentity>>>,
): Promise<void> {
  const records = await readQrRecords(writer, scope);
  if (
    ![identity.user, identity.signer].every((pair) =>
      records.some(
        (record) =>
          record.ticket?.id === pair.enrollmentId &&
          record.pair === pair.pairId &&
          record.result === "closed",
      ),
    )
  )
    throw new QrChecking("saved");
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
    const state = await settleRecipient(rt.wasm, writer, api, scope, true);
    const before = await inspectRegistrationCancellation(writer);
    if (before === null) return "checking";
    if (before.identity) await requireClosedIdentity(writer, scope, before.identity);
    // A lost start can still be in flight when the server first sees this key.
    // Authentication failure alone is not proof that it never registered.
    if (state === "unknown") return "checking";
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

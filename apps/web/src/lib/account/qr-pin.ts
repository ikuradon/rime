import type { DeviceList, KeyPurpose } from "@rime/api-types";
import { ApiFailure, opId, type ApiClient } from "../api/index.ts";
import { jsonBytes } from "../api/client.ts";
import {
  clearClosedQrCandidate,
  clearQrProbes,
  finishQrPairing,
  listOps,
  readQrRecords,
  readShare,
  saveQrProbe,
  type PairingIdentity,
  type QrScope,
  type Writer,
} from "../storage/index.ts";
import { messages } from "./protocol.ts";
import { QrChecking, settleRecipientRecord } from "./qr-cleanup.ts";
import { checked, isReply } from "./responses.ts";
import { wasmCall, type AccountWasm, type DeviceKey, type DeviceShare } from "./wasm.ts";

export class QrRetainedClosed extends Error {}

/** The old candidate must refer to two authenticated boxes from the same trial. */
export async function requireQrEvidence(
  writer: Writer,
  scope: QrScope,
  candidate: PairingIdentity,
): Promise<void> {
  const records = await readQrRecords(writer, scope);
  const find = (purpose: KeyPurpose) =>
    records.find((record) => {
      const pair = candidate[purpose];
      return (
        record.purpose === purpose &&
        record.ticket?.id === pair.enrollmentId &&
        record.pair === pair.pairId &&
        record.group === pair.groupKey
      );
    });
  const user = find("user");
  const signer = find("signer");
  if (
    !user ||
    !signer ||
    (candidate.qr?.retained !== true &&
      (user.owner !== signer.owner ||
        user.generation !== signer.generation ||
        (candidate.qr !== undefined &&
          (user.owner !== candidate.qr.owner || user.generation !== candidate.qr.generation))))
  )
    throw new QrChecking("saved");
}

export async function probeQrUser(
  writer: Writer,
  api: ApiClient,
  scope: QrScope,
  candidate: PairingIdentity,
): Promise<"active" | "pending" | "closed"> {
  // Older observations are never retried by the new owner.
  await clearQrProbes(writer, scope, candidate, await listOps(writer));
  const id = opId();
  const body = jsonBytes({ step: "storage_challenge", op_id: id });
  const op = await saveQrProbe(writer, scope, candidate, id, body);
  try {
    const reply = checked(
      await api.sendBytes("POST", messages(candidate.user.enrollmentId), body),
      isReply,
    );
    if (reply.step === "storage_challenge") return "pending";
    if (reply.step === "active" && reply.pair_id === candidate.user.pairId) return "active";
    throw new QrChecking("saved");
  } catch (error) {
    if (
      error instanceof ApiFailure &&
      ((error.status === 410 && error.code === "enrollment_closed") ||
        (error.status === 404 && error.code === "not_found"))
    )
      return "closed";
    throw error;
  } finally {
    // A later observation uses a new op. Even an unknown response ends this lookup.
    await clearQrProbes(writer, scope, candidate, [op], id);
  }
}

async function withStoredPair<T>(
  wasm: AccountWasm,
  writer: Writer,
  candidate: PairingIdentity,
  purpose: KeyPurpose,
  read: (share: DeviceShare, bytes: Uint8Array) => T | Promise<T>,
): Promise<T> {
  const pair = candidate[purpose];
  const bytes = await readShare(writer, pair.pairId);
  if (bytes === null) throw new ApiFailure("storage_failed");
  try {
    const share = wasmCall(
      () => wasm.DeviceShare.open(bytes, purpose, pair.groupKey),
      "storage_failed",
    );
    try {
      if (share.pairId !== pair.pairId || share.purpose !== purpose)
        throw new ApiFailure("storage_failed");
      return await read(share, bytes);
    } finally {
      share.free();
    }
  } finally {
    bytes.fill(0);
  }
}

/** Only call with an exact active result from probeQrUser. */
export function verifyQrUser(
  wasm: AccountWasm,
  writer: Writer,
  key: DeviceKey,
  candidate: PairingIdentity,
) {
  return withStoredPair(wasm, writer, candidate, "user", (share) =>
    wasmCall(
      () =>
        wasm.PairingPin.verify(
          key,
          {
            accountId: candidate.accountId,
            senderKey: candidate.senderKey,
            userEnrollmentId: candidate.user.enrollmentId,
            userPairId: candidate.user.pairId,
            userGroupKey: candidate.user.groupKey,
            signerGroupKey: candidate.signer.groupKey,
          },
          share,
          candidate.user,
        ),
      "storage_failed",
    ),
  );
}

export async function confirmQrCompletion(
  wasm: AccountWasm,
  writer: Writer,
  scope: QrScope,
  candidate: PairingIdentity,
  list: DeviceList,
): Promise<void> {
  const target = list.devices.find((device) => device.device_key === scope.key);
  if (
    list.account_id !== candidate.accountId ||
    target?.state !== "active" ||
    list.user_key !== candidate.user.groupKey ||
    list.signer_key !== candidate.signer.groupKey
  )
    throw new QrChecking("saved");
  const verify = (share: DeviceShare) => {
    if (
      !target.pairs.some(
        (pair) =>
          pair.purpose === share.purpose &&
          pair.state === "active" &&
          pair.pair_id === share.pairId &&
          pair.device_share === share.verifyingShare(),
      )
    )
      throw new QrChecking("saved");
  };
  await withStoredPair(wasm, writer, candidate, "user", async (user, userBytes) => {
    verify(user);
    await withStoredPair(wasm, writer, candidate, "signer", async (signer, signerBytes) => {
      verify(signer);
      await finishQrPairing(writer, scope, candidate, { user: userBytes, signer: signerBytes });
    });
  });
}

/** Called only after the exact A target has responded closed. */
export async function closeQrUser(
  wasm: AccountWasm,
  writer: Writer,
  scope: QrScope,
  candidate: PairingIdentity,
): Promise<void> {
  const user = (await readQrRecords(writer, scope)).find(
    (record) =>
      record.ticket?.id === candidate.user.enrollmentId &&
      record.purpose === "user" &&
      record.pair === candidate.user.pairId &&
      record.group === candidate.user.groupKey,
  );
  if (user === undefined || (user.result !== undefined && user.result !== "closed"))
    throw new QrChecking("saved");
  if (user.result === undefined) await settleRecipientRecord(wasm, writer, scope, user);
  await clearClosedQrCandidate(writer, scope, candidate);
}

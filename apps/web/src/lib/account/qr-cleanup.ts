import { ApiFailure, type ApiClient } from "../api/index.ts";
import {
  listOps,
  acceptQrTime,
  loadEnrollment,
  pruneQrHistory,
  qrStartWindow,
  readQrRecords,
  readShare,
  settleQrRecord,
  type QrRecord,
  type QrScope,
  type Writer,
} from "../storage/index.ts";
import { devices } from "./devices.ts";
import { cancelEnrollment } from "./initial.ts";
import { pendingEnrollments } from "./pairing-state.ts";
import { messages } from "./protocol.ts";
import { expectStep } from "./responses.ts";
import { wasmCall, type AccountWasm } from "./wasm.ts";

// Authentication can accept a start 60 seconds after its last signature,
// and enrollment is then live for at most another 900 seconds.

export class QrChecking extends Error {
  constructor(readonly reason: "pending" | "saved") {
    super("QR enrollment needs reconciliation");
  }
}

export function unknownRecipient(error: unknown): boolean {
  return error instanceof ApiFailure && error.code === "unauthorized" && error.status === 401;
}

async function cancelKnown(api: ApiClient, id: string): Promise<boolean> {
  try {
    await cancelEnrollment(api, id);
    return true;
  } catch (error) {
    if (error instanceof ApiFailure) {
      if (error.code === "enrollment_closed" || error.code === "not_found") return true;
      if (error.code === "conflict") return false;
    }
    throw error;
  }
}

function activePair(
  pairId: string | undefined,
  purpose: QrRecord["purpose"],
  target: Awaited<ReturnType<typeof donorTarget>>,
): boolean {
  return (
    target?.pairs.some(
      (pair) => pair.state === "active" && pair.purpose === purpose && pair.pair_id === pairId,
    ) === true
  );
}

export async function donorTarget(api: ApiClient, scope: QrScope) {
  return (await donorRoster(api, scope)).devices.find((device) => device.device_key === scope.peer);
}

async function donorRoster(api: ApiClient, scope: QrScope) {
  const list = await devices(api);
  if (list.account_id !== scope.account) throw new ApiFailure("invalid_response");
  return list;
}

async function recoveredPair(api: ApiClient, id: string): Promise<string | undefined> {
  try {
    const reply = await api.request("GET", `/v1/enrollments/${id}/status`);
    return expectStep(reply, "active").pair_id;
  } catch (error) {
    if (error instanceof ApiFailure && error.status === 404 && error.code === "not_found")
      return undefined;
    throw error;
  }
}

/** Older settled rows may have kept the ticket without its recovered pair ID. */
export async function hasRetainedDonorEvidence(
  writer: Writer,
  api: ApiClient,
  scope: QrScope,
  pairId: string,
): Promise<boolean> {
  const records = (await readQrRecords(writer, scope)).filter(
    (record) => record.purpose === "user" && record.result === "active",
  );
  if (records.some((record) => record.pair === pairId)) return true;
  for (const record of records) {
    if (
      record.pair === undefined &&
      record.ticket !== undefined &&
      // oxlint-disable-next-line eslint/no-await-in-loop -- Stop at the first authenticated match.
      (await recoveredPair(api, record.ticket.id)) === pairId
    )
      return true;
  }
  return false;
}

async function settleDonorRecord(
  writer: Writer,
  api: ApiClient,
  scope: QrScope,
  record: QrRecord,
  target: Awaited<ReturnType<typeof donorTarget>>,
  serverTime: number,
): Promise<boolean> {
  const id = record.ticket?.id;
  let pair = record.pair;
  let active = activePair(pair, record.purpose, target);
  const noIdResolved = record.ts === undefined || serverTime > record.ts + qrStartWindow;
  if (!active && id === undefined && !noIdResolved) return false;
  if (!active && id !== undefined && !(await cancelKnown(api, id))) {
    // Cancellation can race with activation. Bind the ticket to a pair before
    // checking a fresh roster for the original recipient and purpose.
    pair ??= await recoveredPair(api, id);
    active = pair !== undefined && activePair(pair, record.purpose, await donorTarget(api, scope));
    if (!active) return false;
  }
  const prefix = `${scope.origin} ${scope.key} POST `;
  const operations = (await listOps(writer)).filter(
    (op) =>
      (op.opId === record.id && op.kind === prefix + "/v1/enrollments") ||
      (id !== undefined && op.opId === record.contribution && op.kind === prefix + messages(id)),
  );
  await settleQrRecord(
    writer,
    scope,
    record,
    active
      ? "active"
      : id === undefined
        ? record.ts === undefined
          ? "unsent"
          : "expired"
        : "closed",
    {
      operations,
      enrollment: id === undefined ? null : await loadEnrollment(writer, id),
      share: null,
    },
    active ? pair : undefined,
  );
  return true;
}

/** Only recorded starts contribute IDs. A list is evidence of status, never ownership. */
export async function settleDonor(
  writer: Writer,
  api: ApiClient,
  scope: QrScope,
  refreshAfterClosure = false,
) {
  const unresolved = (await readQrRecords(writer, scope)).filter((row) => !row.result);
  const { server_time: serverTime } = await api.server();
  if (!(await acceptQrTime(writer, scope, serverTime))) throw new QrChecking("pending");
  let list = await donorRoster(api, scope);
  const find = () => list.devices.find((device) => device.device_key === scope.peer);
  const target = find();
  let waiting = false;
  for (const record of unresolved) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Closure and its durable result are ordered.
    if (!(await settleDonorRecord(writer, api, scope, record, target, serverTime))) waiting = true;
  }
  if (waiting) throw new QrChecking("pending");
  if (refreshAfterClosure && unresolved.length > 0) list = await donorRoster(api, scope);
  const peers = list.devices
    .filter(
      (device) =>
        device.state === "enrolling" &&
        device.pairs.some((pair) => pair.state === "active" && pair.purpose === "user"),
    )
    .map((device) => device.device_key);
  await pruneQrHistory(writer, scope, serverTime, { peers });
  return find();
}

async function verifyRemnant(wasm: AccountWasm, writer: Writer, record: QrRecord) {
  const { pair, group, purpose } = record;
  if (pair === undefined || group === undefined) return null;
  const bytes = await readShare(writer, pair);
  if (bytes === null) return null;
  try {
    const share = wasmCall(() => wasm.DeviceShare.open(bytes, purpose, group));
    try {
      if (share.pairId === pair) return bytes;
    } finally {
      share.free();
    }
  } catch {
    // Leave a malformed or unrelated slot in place.
  }
  bytes.fill(0);
  throw new ApiFailure("storage_failed");
}

export async function settleRecipientRecord(
  wasm: AccountWasm,
  writer: Writer,
  scope: QrScope,
  record: QrRecord,
): Promise<void> {
  const id = record.ticket?.id;
  if (id === undefined) throw new ApiFailure("invalid_response");
  const target = `${scope.origin} ${scope.key} POST ${messages(id)}`;
  const operations = (await listOps(writer)).filter((op) => op.kind === target);
  const share = await verifyRemnant(wasm, writer, record);
  try {
    await settleQrRecord(writer, scope, record, "closed", { operations, enrollment: null, share });
  } finally {
    share?.fill(0);
  }
}

/** During shutdown recheck known IDs; during restart also require a fresh pending list. */
export async function settleRecipient(
  wasm: AccountWasm,
  writer: Writer,
  api: ApiClient,
  scope: QrScope,
  recheck: boolean,
  protectedUser?: string,
): Promise<"clear" | "unknown"> {
  const records = await readQrRecords(writer, scope);
  const unresolved = records.filter((row) => !row.result && row.ticket?.id !== protectedUser);
  if (!recheck && unresolved.length === 0) return "clear";
  try {
    const before = await pendingEnrollments(api);
    const status = await Promise.all(
      unresolved.map(async (record) => {
        const id = record.ticket?.id;
        if (id === undefined) throw new ApiFailure("invalid_response");
        return { record, id, closed: await cancelKnown(api, id) };
      }),
    );
    const { enrollments } = unresolved.length === 0 ? before : await pendingEnrollments(api);
    const remaining = new Set(enrollments.map((item) => item.enrollment_id));
    await Promise.all(
      status
        .filter(({ closed, id }) => closed && !remaining.has(id))
        .map(({ record }) => settleRecipientRecord(wasm, writer, scope, record)),
    );
    if (status.some(({ closed }) => !closed)) throw new QrChecking("saved");
    if (enrollments.length > 0) throw new QrChecking("pending");
    return "clear";
  } catch (error) {
    if (records.length === 0 && unknownRecipient(error)) return "unknown";
    throw error;
  }
}

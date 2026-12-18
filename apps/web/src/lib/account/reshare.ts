// oxlint-disable eslint/max-lines -- Both QR envelope variants use the same contribution and retry path.
import {
  PAIRING_URI_PREFIX,
  type DeviceKind,
  type DeviceList,
  type KeyPurpose,
  type PairingInvite,
  type EnrollmentMessage,
  type EnrollmentStart,
  type EnrollmentTicket,
  type SealedBox,
} from "@rime/api-types";
import { ApiFailure, DurableRequests, opId, type ApiClient } from "../api/index.ts";
import { isRecord } from "../api/error.ts";
import {
  deleteEnrollment,
  loadEnrollment,
  limitRegistration,
  readShare,
  saveEnrollmentContribution,
  type DbSource,
} from "../storage/index.ts";
import { devices, knownSharesForReshare } from "./devices.ts";
import type { SealGate } from "./offer-anchor.ts";
import { decode, encode, invalidReply, messages, start, text, utf8 } from "./protocol.ts";
import { expectStep } from "./responses.ts";
import { wasmCall, type AccountWasm, type DeviceKey, type DeviceShare } from "./wasm.ts";
export function pairingInvite(uri: string, origin: string): PairingInvite {
  try {
    if (!uri.startsWith(PAIRING_URI_PREFIX) || uri.length > 1024) throw new Error();
    const invite: unknown = JSON.parse(text.decode(decode(uri.slice(PAIRING_URI_PREFIX.length))));
    if (!isRecord(invite)) throw new Error();
    const key = invite["device_key"];
    const secret = invite["pairing_secret"];
    if (
      invite["v"] !== 1 ||
      invite["server"] !== origin ||
      typeof key !== "string" ||
      !/^[0-9a-f]{64}$/u.test(key) ||
      typeof secret !== "string" ||
      decode(secret).length !== 32
    ) {
      throw new Error();
    }
    return { v: 1, server: origin, device_key: key, pairing_secret: secret };
  } catch {
    throw new ApiFailure("invalid_request");
  }
}

export interface ReshareSource {
  accountId: string;
  key: DeviceKey;
  /** A verified trust anchor, supplied by initial setup or the permission log. */
  anchor: Uint8Array;
  /**
   * `anchor` を選び直す確かめ（t485 P2-1）。各用途は登録の ticket を得た後・封の前にここを通り、落ちたら何も封をせず、
   * 寄与も送らない。
   */
  gate?: SealGate;
  share(purpose: KeyPurpose, list: DeviceList): Promise<DeviceShare>;
}

export function storedSource(
  wasm: AccountWasm,
  source: DbSource,
  key: DeviceKey,
  accountId: string,
  anchor: Uint8Array,
  gate?: SealGate,
): ReshareSource {
  return {
    accountId,
    key,
    anchor,
    ...(gate !== undefined && { gate }),
    async share(purpose, list) {
      const pair = list.devices
        .find((device) => device.device_key === key.publicKey)
        ?.pairs.find((candidate) => candidate.purpose === purpose && candidate.state === "active");
      if (!pair) throw new ApiFailure("forbidden");
      const bytes = await readShare(source, pair.pair_id);
      if (!bytes) throw new ApiFailure("storage_failed");
      try {
        const share = wasmCall(
          () =>
            wasm.DeviceShare.open(
              bytes,
              purpose,
              purpose === "user" ? list.user_key : list.signer_key,
            ),
          "storage_failed",
        );
        if (share.pairId === pair.pair_id && share.verifyingShare() === pair.device_share)
          return share;
        share.free();
        throw new ApiFailure("invalid_response");
      } finally {
        bytes.fill(0);
      }
    },
  };
}

export interface ReshareOperation {
  startId: string;
  contributionId: string;
}

export function reshareOperation(): ReshareOperation {
  return { startId: opId(), contributionId: opId() };
}

export interface ResharedPair {
  enrollmentId: string;
  pairId: string;
  expiresAt: number;
  context: Uint8Array;
}

export interface ReshareTracking {
  validate?(list: DeviceList): void;
  beforeSend(ts: number): Promise<void>;
  ticket(id: string, expiresAt: number): Promise<void>;
  accepted(pairId: string): Promise<void>;
}

function envelopeOf(bytes: Uint8Array): SealedBox {
  let value: unknown;
  try {
    value = JSON.parse(text.decode(bytes));
  } catch {
    throw new ApiFailure("storage_failed");
  }
  if (
    !isRecord(value) ||
    value["v"] !== 1 ||
    typeof value["ciphertext"] !== "string" ||
    typeof value["sender_key"] !== "string"
  )
    invalidReply();
  return { v: 1, ciphertext: value["ciphertext"], sender_key: value["sender_key"] };
}

export interface ReshareChannel {
  recipientKey: string;
  seal(bundle: Uint8Array, anchor: Uint8Array, retainedUser?: string): SealedBox;
}

export function qrChannel(
  wasm: AccountWasm,
  key: DeviceKey,
  invite: PairingInvite,
): ReshareChannel {
  return {
    recipientKey: invite.device_key,
    seal(bundle, anchor, retainedUser) {
      const secret = decode(invite.pairing_secret);
      try {
        return retainedUser === undefined
          ? wasm.sealBundle(key, invite.device_key, secret, bundle, anchor)
          : wasm.sealBundleB(key, invite.device_key, secret, bundle, anchor, retainedUser);
      } finally {
        secret.fill(0);
      }
    },
  };
}

// oxlint-disable-next-line eslint/max-lines-per-function -- Keep the short-lived sealing material within one cleanup scope.
async function contribution(
  wasm: AccountWasm,
  db: DbSource,
  offer: ReshareSource,
  channel: ReshareChannel,
  share: DeviceShare,
  ticket: EnrollmentTicket & { start: Extract<EnrollmentStart, { kind: "reshare" }> },
  context: Uint8Array,
  known: string[],
  retainedUser?: string,
): Promise<EnrollmentMessage> {
  const id = ticket.enrollment_id;
  let saved = await loadEnrollment(db, id);
  if (!saved) {
    const commitment = decode(ticket.start.server_commitment);
    const result = wasmCall(
      () => wasm.reshareStart(share, context, commitment, known),
      "invalid_response",
    );
    try {
      const recipientBytes = result.forNewDevice;
      try {
        const box = wasmCall(() => channel.seal(recipientBytes, offer.anchor, retainedUser));
        saved = await saveEnrollmentContribution(db, id, {
          forServer: result.forServer,
          envelope: utf8.encode(JSON.stringify(box)),
        });
      } finally {
        recipientBytes.fill(0);
      }
    } finally {
      result.free();
    }
  }
  return {
    step: "reshare_contribution",
    for_server: encode(saved.forServer),
    sealed_for_new_device: envelopeOf(saved.envelope),
  };
}

async function startReshare(
  wasm: AccountWasm,
  requests: DurableRequests,
  operation: ReshareOperation,
  source: ReshareSource,
  channel: ReshareChannel,
  share: DeviceShare,
  to: { name: string; kind: DeviceKind; purpose: KeyPurpose },
  digest: string,
) {
  const ticket = await start(requests, operation.startId, {
    kind: "reshare",
    purpose: to.purpose,
    source_pair: share.pairId,
    new_device_key: channel.recipientKey,
    new_device_name: to.name,
    new_device_kind: to.kind,
    known_shares_digest: digest,
  });
  const details = ticket.start;
  if (
    ticket.account_id !== source.accountId ||
    ticket.purpose !== to.purpose ||
    details.kind !== "reshare" ||
    details.group_key !== share.publicKey
  )
    invalidReply();
  if (
    wasmCall(() => wasm.knownSharesDigest(details.known_device_shares), "invalid_response") !==
    digest
  ) {
    throw new ApiFailure("conflict");
  }
  return { ...ticket, start: details };
}

/** D1 (also the recovery kit). Use the same operation IDs until the enrollment ends. */
// oxlint-disable-next-line eslint/require-await -- Invalid QR input is reported as a rejected promise.
export async function offerReshare(
  wasm: AccountWasm,
  db: DbSource,
  api: ApiClient,
  source: ReshareSource,
  inviteUri: string,
  name: string,
  kind: DeviceKind,
  purpose: KeyPurpose,
  operation: ReshareOperation,
  tracking?: ReshareTracking,
  retainedUser?: string,
): Promise<ResharedPair> {
  return offerReshareOn(
    wasm,
    db,
    api,
    source,
    qrChannel(wasm, source.key, pairingInvite(inviteUri, api.origin)),
    name,
    kind,
    purpose,
    operation,
    tracking,
    retainedUser,
  );
}

export async function offerReshareOn(
  wasm: AccountWasm,
  db: DbSource,
  api: ApiClient,
  source: ReshareSource,
  channel: ReshareChannel,
  name: string,
  kind: DeviceKind,
  purpose: KeyPurpose,
  operation: ReshareOperation,
  tracking?: ReshareTracking,
  retainedUser?: string,
): Promise<ResharedPair> {
  try {
    return await offerOn(
      wasm,
      db,
      api,
      source,
      channel,
      { name, kind, purpose },
      operation,
      tracking,
      retainedUser,
    );
  } catch (error) {
    // 関門の前に止まった用途は、待っているほかの用途も封の前に止める（関門の後なら何もしない）。
    source.gate?.leave(error);
    throw error;
  }
}

// oxlint-disable-next-line eslint/max-lines-per-function -- The share stays open through start, sealing and contribution.
async function offerOn(
  wasm: AccountWasm,
  db: DbSource,
  api: ApiClient,
  source: ReshareSource,
  channel: ReshareChannel,
  { name, kind, purpose }: { name: string; kind: DeviceKind; purpose: KeyPurpose },
  operation: ReshareOperation,
  tracking?: ReshareTracking,
  retainedUser?: string,
): Promise<ResharedPair> {
  if (api.signer?.publicKey !== source.key.publicKey) throw new ApiFailure("invalid_request");
  if (retainedUser !== undefined && (purpose !== "signer" || kind !== "browser"))
    throw new ApiFailure("invalid_request");
  const list = await devices(api);
  tracking?.validate?.(list);
  const known = await knownSharesForReshare(db, list, source.accountId, purpose);
  const digest = wasmCall(() => wasm.knownSharesDigest(known));
  const requests = new DurableRequests(db, api);
  const share = await source.share(purpose, list);
  try {
    const ticket = await startReshare(
      wasm,
      tracking === undefined
        ? requests
        : new DurableRequests(
            db,
            api.recordSignedSend((ts) => tracking.beforeSend(ts)),
          ),
      operation,
      source,
      channel,
      share,
      { name, kind, purpose },
      digest,
    );
    await tracking?.ticket(ticket.enrollment_id, ticket.expires_at);
    limitRegistration(db, api.millisecondsUntil(ticket.expires_at));
    // 封の前に、選んだアンカーを読み直したログで確かめる（追加の途中で復旧が終わっていれば、どの用途も封をしない）。
    await source.gate?.arrive();
    const id = ticket.enrollment_id;
    const context = wasmCall(() =>
      wasm.reshareContext(share, source.accountId, id, channel.recipientKey, known),
    );
    const body = await contribution(
      wasm,
      db,
      source,
      channel,
      share,
      ticket,
      context,
      known,
      retainedUser,
    );
    const accepted = expectStep(
      await requests.postPrivate(operation.contributionId, messages(id), body),
      "accepted",
    );
    await tracking?.accepted(accepted.pair_id);
    return { enrollmentId: id, pairId: accepted.pair_id, expiresAt: ticket.expires_at, context };
  } finally {
    share.free();
  }
}

/** Discard retry material after the recipient activates or the enrollment closes. */
export async function finishReshare(
  db: DbSource,
  api: ApiClient,
  enrollment: string,
  operation: ReshareOperation,
): Promise<void> {
  const requests = new DurableRequests(db, api);
  await requests.complete(operation.contributionId);
  await requests.complete(operation.startId);
  await deleteEnrollment(db, enrollment);
}

export async function offerDevice(
  wasm: AccountWasm,
  db: DbSource,
  api: ApiClient,
  source: ReshareSource,
  inviteUri: string,
  name: string,
  kind: DeviceKind,
  operations: Record<KeyPurpose, ReshareOperation>,
): Promise<Record<KeyPurpose, ResharedPair>> {
  const offer = (purpose: KeyPurpose) =>
    offerReshare(wasm, db, api, source, inviteUri, name, kind, purpose, operations[purpose]);
  const [user, signer] = await Promise.all([offer("user"), offer("signer")]);
  return { user, signer };
}

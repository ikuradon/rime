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
  appendKnownShare,
  deleteEnrollment,
  listKnownShares,
  loadEnrollment,
  readShare,
  saveEnrollmentContribution,
  saveEnrollmentEnvelope,
  type DbSource,
} from "../storage/index.ts";
import { devices } from "./initial.ts";
import { decode, encode, invalidReply, message, purposes, start, text, utf8 } from "./protocol.ts";
import type { AccountWasm, DeviceKey, DeviceShare } from "./wasm.ts";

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
  share(purpose: KeyPurpose, list: DeviceList): Promise<DeviceShare>;
}

export function storedSource(
  wasm: AccountWasm,
  source: DbSource,
  key: DeviceKey,
  accountId: string,
  anchor: Uint8Array,
): ReshareSource {
  return {
    accountId,
    key,
    anchor,
    async share(purpose, list) {
      const pair = list.devices
        .find((device) => device.device_key === key.publicKey)
        ?.pairs.find((candidate) => candidate.purpose === purpose && candidate.state === "active");
      if (!pair) throw new ApiFailure("forbidden");
      const bytes = await readShare(source, pair.pair_id);
      if (!bytes) throw new ApiFailure("storage_failed");
      try {
        const share = wasm.DeviceShare.open(
          bytes,
          purpose,
          purpose === "user" ? list.user_key : list.signer_key,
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

async function knownShares(
  db: DbSource,
  list: DeviceList,
  accountId: string,
  purpose: KeyPurpose,
): Promise<string[]> {
  if (list.account_id !== accountId) invalidReply();
  const pairs = list.devices.flatMap((device) =>
    device.pairs.filter((pair) => pair.state !== "pending"),
  );
  const observed = new Set(pairs.map((pair) => pair.device_share));
  const seen = await listKnownShares(db, accountId);
  if (seen.some((point) => !observed.has(point))) invalidReply();
  const previous = new Set(seen);
  const unseen = [...observed].filter((point) => !previous.has(point));
  await Promise.all(unseen.map((point) => appendKnownShare(db, accountId, point)));
  return pairs.filter((pair) => pair.purpose === purpose).map((pair) => pair.device_share);
}

function envelopeOf(bytes: Uint8Array): SealedBox {
  const value: unknown = JSON.parse(text.decode(bytes));
  if (
    !isRecord(value) ||
    value["v"] !== 1 ||
    typeof value["ciphertext"] !== "string" ||
    typeof value["sender_key"] !== "string"
  )
    invalidReply();
  return { v: 1, ciphertext: value["ciphertext"], sender_key: value["sender_key"] };
}

async function contribution(
  wasm: AccountWasm,
  db: DbSource,
  offer: ReshareSource,
  invite: PairingInvite,
  share: DeviceShare,
  ticket: EnrollmentTicket & { start: Extract<EnrollmentStart, { kind: "reshare" }> },
  context: Uint8Array,
  known: string[],
): Promise<EnrollmentMessage> {
  const id = ticket.enrollment_id;
  let saved = await loadEnrollment(db, id);
  if (!saved) {
    const result = wasm.reshareStart(share, context, decode(ticket.start.server_commitment), known);
    try {
      saved = await saveEnrollmentContribution(db, id, result);
    } finally {
      result.free();
    }
  }
  let envelope = saved.envelope;
  if (!envelope) {
    const secret = decode(invite.pairing_secret);
    try {
      const box = wasm.sealBundle(
        offer.key,
        invite.device_key,
        secret,
        saved.forNewDevice,
        offer.anchor,
      );
      envelope = await saveEnrollmentEnvelope(db, id, utf8.encode(JSON.stringify(box)));
    } finally {
      secret.fill(0);
    }
  }
  return {
    step: "reshare_contribution",
    for_server: encode(saved.forServer),
    sealed_for_new_device: envelopeOf(envelope),
  };
}

async function startReshare(
  wasm: AccountWasm,
  requests: DurableRequests,
  operation: ReshareOperation,
  source: ReshareSource,
  invite: PairingInvite,
  share: DeviceShare,
  to: { name: string; kind: DeviceKind; purpose: KeyPurpose },
  digest: string,
) {
  const ticket = await start(requests, operation.startId, {
    kind: "reshare",
    purpose: to.purpose,
    source_pair: share.pairId,
    new_device_key: invite.device_key,
    new_device_name: to.name,
    new_device_kind: to.kind,
    known_shares_digest: digest,
  });
  // The server binds this digest to its purpose-specific list version.
  const details = ticket.start;
  if (
    ticket.account_id !== source.accountId ||
    ticket.purpose !== to.purpose ||
    details.kind !== "reshare" ||
    details.group_key !== share.publicKey ||
    wasm.knownSharesDigest(details.known_device_shares) !== digest
  )
    invalidReply();
  return { ...ticket, start: details };
}

/** D1 (also the recovery kit). Use the same operation IDs until the enrollment ends. */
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
): Promise<ResharedPair> {
  if (api.signer?.publicKey !== source.key.publicKey) throw new ApiFailure("invalid_request");
  const invite = pairingInvite(inviteUri, api.origin);
  const list = await devices(api);
  const known = await knownShares(db, list, source.accountId, purpose);
  const digest = wasm.knownSharesDigest(known);
  const requests = new DurableRequests(db, api);
  const share = await source.share(purpose, list);
  try {
    const ticket = await startReshare(
      wasm,
      requests,
      operation,
      source,
      invite,
      share,
      { name, kind, purpose },
      digest,
    );
    const id = ticket.enrollment_id;
    const context = wasm.reshareContext(share, source.accountId, id, invite.device_key, known);
    const accepted = await message(
      requests,
      id,
      operation.contributionId,
      () => contribution(wasm, db, source, invite, share, ticket, context, known),
      "accepted",
    );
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
  const [user, signer] = await Promise.all(purposes.map((purpose) => offer(purpose)));
  if (!user || !signer) invalidReply();
  return { user, signer };
}

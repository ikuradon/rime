// oxlint-disable eslint/max-lines -- offer targets (QR, SAS) live beside the reshare flow they seal for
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
  readShare,
  saveEnrollmentSealed,
  type DbSource,
  type TrialGate,
} from "../storage/index.ts";
import { devices, knownSharesForReshare } from "./devices.ts";
import { decode, encode, invalidReply, messages, start, text, utf8 } from "./protocol.ts";
import { expectStep } from "./responses.ts";
import {
  wasmCall,
  type AccountWasm,
  type DeviceKey,
  type DeviceShare,
  type SasSource,
} from "./wasm.ts";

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

/**
 * Who the sealed box is for, and how it is sealed. A QR invite seals with its pairing_secret;
 * a SAS-verified recipient seals through its own handle, whose secret never leaves wasm.
 */
export interface OfferTarget {
  /** The recipient's device key (K2). */
  readonly deviceKey: string;
  /** Seals the ordinary A/B box, or the B-only box when `retainedUserPairId` is given. */
  seal(forNewDevice: Uint8Array, anchor: Uint8Array, retainedUserPairId?: string): SealedBox;
}

export function inviteTarget(
  wasm: AccountWasm,
  key: DeviceKey,
  invite: PairingInvite,
): OfferTarget {
  return {
    deviceKey: invite.device_key,
    seal(forNewDevice, anchor, retained) {
      const secret = decode(invite.pairing_secret);
      try {
        return retained === undefined
          ? wasmCall(() => wasm.sealBundle(key, invite.device_key, secret, forNewDevice, anchor))
          : wasmCall(() =>
              wasm.sealBundleB(key, invite.device_key, secret, forNewDevice, anchor, retained),
            );
      } finally {
        secret.fill(0);
      }
    },
  };
}

export function sasTarget(source: SasSource): OfferTarget {
  return {
    deviceKey: source.recipientKey,
    seal(forNewDevice, anchor, retained) {
      return retained === undefined
        ? wasmCall(() => source.sealBundle(forNewDevice, anchor))
        : wasmCall(() => source.sealBundleB(forNewDevice, anchor, retained));
    },
  };
}

/** Called around one enrollment's start so D1 can clean it up if the result is unknown (4.5.3). */
export interface StartHooks {
  /** Before the start POST may be sent for the first time. */
  beforeStart?(): Promise<void>;
  /** The ticket is known (also on a retry that returns the stored ticket). */
  ticket?(enrollmentId: string, expiresAt: number): Promise<void>;
  /** The contribution was accepted. */
  accepted?(pairId: string): Promise<void>;
}

export interface OfferOptions {
  /** B only: the retained A's pair id, matched to the sender's old record. */
  retainedUserPairId?: string;
  /** Stops sealing and sending once passed (the 15 minutes after this device's finish). */
  until?: { expired(): boolean };
  /** Checks the trial's ownership and generation just before each step. */
  guard?: () => Promise<void>;
  hooks?: StartHooks;
  /** The open generation: the durable operations and the sealed record commit only while it is. */
  gate?: TrialGate;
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

async function contribution(
  wasm: AccountWasm,
  db: DbSource,
  offer: ReshareSource,
  target: OfferTarget,
  share: DeviceShare,
  ticket: EnrollmentTicket & { start: Extract<EnrollmentStart, { kind: "reshare" }> },
  context: Uint8Array,
  known: string[],
  retained: string | undefined,
  live: () => Promise<void>,
  gate: TrialGate | undefined,
): Promise<EnrollmentMessage> {
  const id = ticket.enrollment_id;
  let saved = await loadEnrollment(db, id);
  // An older version kept the plaintext of the box (secret share material) and sealed it later.
  // Such a record is wiped and never resumed: the enrollment ends instead.
  if (saved && (saved.forNewDevice.length > 0 || saved.envelope === null)) {
    await deleteEnrollment(db, id);
    throw new ApiFailure("conflict");
  }
  if (saved === null) {
    const commitment = decode(ticket.start.server_commitment);
    await live();
    const result = wasmCall(
      () => wasm.reshareStart(share, context, commitment, known),
      "invalid_response",
    );
    try {
      // Sealed in memory; only the server's part and the sealed box are written.
      const box = target.seal(result.forNewDevice, offer.anchor, retained);
      await live();
      saved = await saveEnrollmentSealed(
        db,
        id,
        { forServer: result.forServer, envelope: utf8.encode(JSON.stringify(box)) },
        gate,
      );
    } finally {
      result.free();
    }
  }
  if (saved?.envelope === null || saved === null) throw new ApiFailure("storage_failed");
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
  target: OfferTarget,
  share: DeviceShare,
  to: { name: string; kind: DeviceKind; purpose: KeyPurpose },
  digest: string,
) {
  const ticket = await start(requests, operation.startId, {
    kind: "reshare",
    purpose: to.purpose,
    source_pair: share.pairId,
    new_device_key: target.deviceKey,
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
// oxlint-disable-next-line eslint/max-lines-per-function -- start, ticket, seal and contribution share one share handle
export async function offerReshare(
  wasm: AccountWasm,
  db: DbSource,
  api: ApiClient,
  source: ReshareSource,
  recipient: string | OfferTarget,
  name: string,
  kind: DeviceKind,
  purpose: KeyPurpose,
  operation: ReshareOperation,
  options: OfferOptions = {},
): Promise<ResharedPair> {
  if (api.signer?.publicKey !== source.key.publicKey) throw new ApiFailure("invalid_request");
  const target =
    typeof recipient === "string"
      ? inviteTarget(wasm, source.key, pairingInvite(recipient, api.origin))
      : recipient;
  const { guard, hooks, until } = options;
  // Checked before each step that acts: this generation is still open, this device's window and
  // the enrollment's own expiry have not passed.
  let expiry: number | undefined;
  const live = async (): Promise<void> => {
    await guard?.();
    if (until?.expired() === true || (expiry !== undefined && api.now() >= expiry)) {
      throw new ApiFailure("enrollment_closed");
    }
  };
  await live();
  const list = await devices(api);
  const known = await knownSharesForReshare(db, list, source.accountId, purpose);
  const digest = wasmCall(() => wasm.knownSharesDigest(known));
  const requests = new DurableRequests(db, api, options.gate);
  const share = await source.share(purpose, list);
  try {
    await live();
    // The record that lets a later generation clean this start up goes down before any send.
    await hooks?.beforeStart?.();
    await live();
    const ticket = await startReshare(
      wasm,
      requests,
      operation,
      source,
      target,
      share,
      { name, kind, purpose },
      digest,
    );
    const id = ticket.enrollment_id;
    expiry = ticket.expires_at;
    // A ticket that arrives late is still recorded, so that its enrollment can be cancelled.
    await hooks?.ticket?.(id, ticket.expires_at);
    await live();
    const context = wasmCall(() =>
      wasm.reshareContext(share, source.accountId, id, target.deviceKey, known),
    );
    const body = await contribution(
      wasm,
      db,
      source,
      target,
      share,
      ticket,
      context,
      known,
      options.retainedUserPairId,
      live,
      options.gate,
    );
    await live();
    const accepted = expectStep(
      await requests.postPrivate(operation.contributionId, messages(id), body),
      "accepted",
    );
    await hooks?.accepted?.(accepted.pair_id);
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

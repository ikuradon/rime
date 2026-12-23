import type { JobClaim, SessionUpdate, UnsignedNostrEvent, UserSignature } from "@rime/api-types";
import type { DeviceShare } from "../account/wasm.ts";
import { ApiFailure } from "../api/index.ts";
import type { Nip46Request } from "../policy/index.ts";
import type { DbSource } from "../storage/index.ts";
import { readShare } from "../storage/index.ts";
import type { Jobs } from "./jobs.ts";
import { fromWire, signingParts, type SignerWasm } from "./wasm.ts";

export type Answer = { result: string; session?: SessionUpdate } | { error: string };
/** Sends one prepared effect. The caller may send the same bytes again; nothing is signed anew. */
export type Carry = <T>(send: () => Promise<T>) => Promise<T>;
export const once: Carry = (send) => send();
type BeforeSign = (event: UnsignedNostrEvent) => Promise<string | null>;

export interface MethodContext {
  wasm: SignerWasm;
  jobs: Jobs;
  db: DbSource;
  userKey: string;
  carry?: Carry;
}

export async function openShare(
  { wasm, db }: Pick<MethodContext, "wasm" | "db">,
  pair: string,
  purpose: "user" | "signer",
  key: string,
): Promise<DeviceShare> {
  const bytes = await readShare(db, pair);
  if (bytes === null) throw new ApiFailure("storage_failed");
  try {
    const share = wasm.DeviceShare.open(bytes, purpose, key);
    if (share.pairId === pair && share.purpose === purpose && share.publicKey === key) return share;
    share.free();
    throw new ApiFailure("storage_failed");
  } finally {
    bytes.fill(0);
  }
}

export async function perform(
  context: MethodContext,
  job: JobClaim,
  request: Nip46Request,
  signatures: UserSignature[],
  relays: () => readonly string[] | Promise<readonly string[]>,
  beforeSign?: BeforeSign,
): Promise<Answer> {
  const { jobs, userKey, carry = once } = context;
  const { job_id: id, lease } = job;
  switch (request.method) {
    case "connect":
      // Always "ack": NDK accepts nothing else, and only nostrconnect:// answers echo the secret (outbound).
      // With a verified known session, begin only checks the claim generation.
      return {
        result: "ack",
        session: { begin: { client_generation: job.client_generation } },
      };
    case "logout":
      return { result: "ack", session: { end: "logout" } };
    case "get_public_key":
      return { result: userKey };
    case "ping":
      return { result: "pong" };
    case "unsupported":
      return { error: "unsupported" };
    case "sign_event":
      return sign(context, job, request.event, signatures, beforeSign);
    case "switch_relays": {
      const candidates = [...(await relays())];
      const { ready } = await carry(() =>
        jobs.step(id, { step: "prepare_relays", lease, relays: candidates }, "prepare_relays"),
      );
      return ready.length === 0
        ? { result: "null" }
        : { result: JSON.stringify(ready), session: { relays: ready } };
    }
    case "nip04_decrypt":
    case "nip04_encrypt":
    case "nip44_decrypt":
    case "nip44_encrypt":
      return crypt(context, job, request);
    default:
      throw new ApiFailure("invalid_request");
  }
}

async function sign(
  context: MethodContext,
  job: JobClaim,
  event: UnsignedNostrEvent,
  inherited: UserSignature[],
  beforeSign: BeforeSign | undefined,
): Promise<Answer> {
  const { wasm, jobs, userKey, carry = once } = context;
  const eventId = wasm.eventId(event);
  const previous = job.progress.user_signature ?? inherited[0];
  if (previous !== undefined) return verify(wasm, event, userKey, eventId, previous);
  if (job.user_commitment === undefined) return { error: "invalid_signature" };
  const share = await openShare(context, job.user_pair, "user", userKey);
  try {
    if (beforeSign !== undefined) {
      const error = await beforeSign(event);
      if (error !== null) return { error };
    }
    const signed = {
      step: "sign_user_event",
      lease: job.lease,
      event_id: eventId,
      ...signingParts(wasm, share, event, job.user_commitment),
    } as const;
    const reply = await carry(() => jobs.step(job.job_id, signed, "sign_user_event"));
    return verify(wasm, event, userKey, eventId, reply.signature);
  } finally {
    share.free();
  }
}

function verify(
  wasm: SignerWasm,
  event: UnsignedNostrEvent,
  userKey: string,
  expected: string,
  signature: UserSignature,
): Answer {
  if (signature.event_id !== expected) return { error: "invalid_signature" };
  try {
    const signed = wasm.verifySignature(event, userKey, expected, signature.sig);
    return { result: JSON.stringify(signed) };
  } catch {
    return { error: "invalid_signature" };
  }
}

async function crypt(
  context: MethodContext,
  job: JobClaim,
  request: Extract<Nip46Request, { peer: string }>,
): Promise<Answer> {
  const { wasm, jobs, userKey, carry = once } = context;
  const error = request.method.startsWith("nip04_") ? "nip04_failed" : "nip44_failed";
  if (job.progress.ecdh_peer !== undefined && job.progress.ecdh_peer !== request.peer)
    return { error };

  const share = await openShare(context, job.user_pair, "user", userKey);
  try {
    const reply = await carry(() =>
      jobs.step(
        job.job_id,
        { step: "ecdh_partial", lease: job.lease, peer: request.peer },
        "ecdh_partial",
      ),
    );
    try {
      const key = wasm.ecdhComplete(share, request.peer, fromWire(reply.partial));
      try {
        if (key.purpose !== "user") return { error };
        return { result: userCrypt(wasm, key, request) };
      } finally {
        key.free();
      }
    } catch {
      return { error };
    }
  } finally {
    share.free();
  }
}

function userCrypt(
  wasm: SignerWasm,
  key: Extract<ReturnType<SignerWasm["ecdhComplete"]>, { purpose: "user" }>,
  request: Extract<Nip46Request, { peer: string }>,
): string {
  switch (request.method) {
    case "nip04_encrypt":
      return wasm.nip04Encrypt(key, request.plaintext);
    case "nip04_decrypt":
      return wasm.nip04Decrypt(key, request.ciphertext);
    case "nip44_encrypt":
      return wasm.nip44EncryptRpc(key, request.plaintext);
    case "nip44_decrypt":
      return wasm.nip44DecryptRpc(key, request.ciphertext);
    default:
      throw new ApiFailure("invalid_request");
  }
}

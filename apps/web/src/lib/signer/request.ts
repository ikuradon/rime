// oxlint-disable eslint/max-classes-per-file -- the two reasons to give no reply
import type { JobClaim, NostrEvent } from "@rime/api-types";
import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { isRecord } from "../api/error.ts";
import { decide, type Nip46Request, type Permissions } from "../policy/index.ts";
import type { PermissionSnapshot, RequestIdentity } from "../sync/index.ts";
import { hex32 } from "./jobs.ts";
import type { DecisionRecord } from "./ledger.ts";
import {
  parseRequest,
  type DecodedRequest,
  type SignerConversation,
  type SignerWasm,
} from "./wasm.ts";

export const NIP46_KIND = 24133;
export class NoReply extends Error {}
/** Another record came first: the same request can be judged again from the newer log. */
export class LogMoved extends NoReply {}

export interface ApprovalRequest {
  accountId: string;
  jobId: string;
  client: string;
  request: Pick<Extract<Nip46Request, { method: "connect" }>, "metadata" | "requestedPermissions">;
  deadline: number;
}

export type Approval = { kind: "allow"; permissions: Permissions } | { kind: "deny" };

export function verifiedRequest(wasm: SignerWasm, signerKey: string, job: JobClaim) {
  const event = job.request?.event;
  if (
    event?.kind !== NIP46_KIND ||
    !hex32(event.pubkey) ||
    !hex32(event.id) ||
    event.tags.filter(([tag]) => tag === "p").length !== 1 ||
    !event.tags.some(([tag, key]) => tag === "p" && key === signerKey)
  ) {
    throw new NoReply();
  }
  const { id, sig, pubkey, kind, created_at, tags, content } = event;
  try {
    wasm.verifySignature({ pubkey, kind, created_at, tags, content }, pubkey, id, sig);
  } catch {
    throw new NoReply();
  }
  if (wasm.isNip04Content(event.content)) throw new NoReply();

  return event;
}

export async function decodeRequest(
  { wasm, userKey }: { wasm: SignerWasm; userKey: string },
  job: JobClaim,
  event: NostrEvent,
  key: SignerConversation,
) {
  let plaintext: string;
  try {
    plaintext = wasm.nip44DecryptNip46(key, event.content);
  } catch {
    throw new NoReply();
  }
  const parsed = parseRequest(wasm, plaintext, userKey);
  if (parsed === undefined) throw new NoReply();
  const identity: RequestIdentity = {
    client: event.pubkey,
    requestId: parsed.id,
    requestHash: await digest(plaintext),
    jobId: job.job_id,
  };
  return { parsed, identity };
}

/**
 * Shared mode binds the wire request before interpreting its method. A request with a readable ID always
 * comes back, with `parsed.error` when it can only be refused; a repeated id, method or params does not.
 */
export function decodeSharedRequest(
  {
    wasm,
    accountId,
    userKey,
    signerKey,
  }: {
    wasm: SignerWasm;
    accountId: string;
    userKey: string;
    signerKey: string;
  },
  job: JobClaim,
  key: SignerConversation,
) {
  try {
    const event = verifiedRequest(wasm, signerKey, job);
    const plaintext = wasm.nip44DecryptNip46(key, event.content);
    const binding = key.responseBinding(accountId, signerKey, event.pubkey, plaintext);
    const parsed = parseRequest(wasm, plaintext, userKey);
    if (parsed === undefined) throw new NoReply();
    const operation = "error" in parsed ? plaintext : wireOperation(plaintext);
    const encoder = new TextEncoder();
    const bytes = encoder.encode(operation);
    const legacy = encoder.encode(plaintext);
    try {
      return {
        parsed,
        binding,
        paramsHash: bytesToHex(sha256(bytes)),
        legacyHash: bytesToHex(sha256(legacy)),
        identity: {
          client: event.pubkey,
          jobId: job.job_id,
          requestId: parsed.id,
          requestHash: binding.request_digest,
        } satisfies RequestIdentity,
      };
    } finally {
      bytes.fill(0);
      legacy.fill(0);
    }
  } catch {
    throw new NoReply();
  }
}

/** Wasm rejected duplicate fields and validated the string arguments. */
function wireOperation(plaintext: string): string {
  const envelope: unknown = JSON.parse(plaintext);
  if (!isRecord(envelope)) throw new NoReply();
  return JSON.stringify({ method: envelope["method"], params: envelope["params"] });
}

export function proposal(
  identity: RequestIdentity,
  parsed: DecodedRequest,
  snapshot: PermissionSnapshot,
  approval: Approval | undefined,
  denySpentSecret: boolean,
  prior: DecisionRecord | undefined,
  sessionKnown: boolean,
): DecisionRecord | "ask" {
  const base = { kind: "decision", ...identity } as const;
  if ("error" in parsed) return { ...base, decision: { kind: "deny", reason: parsed.error } };
  const { request } = parsed;
  const client = snapshot.clients.get(identity.client);
  const decision = decide(client, request);
  if (decision.kind === "deny") return { ...base, decision };
  if (request.method === "logout")
    return { ...base, decision: { kind: "allow" }, effect: { kind: "logout" } };
  if (request.method !== "connect") return { ...base, decision: { kind: "allow" } };
  if (prior !== undefined)
    return prior.requestHash === identity.requestHash
      ? { ...prior, ...identity }
      : { ...base, decision: { kind: "deny", reason: "request_id_reused" } };
  if (sessionKnown) return { ...base, decision: { kind: "allow" } };
  if (request.secret === null)
    return { ...base, decision: { kind: "deny", reason: "secret_required" } };
  if (denySpentSecret || !snapshot.secrets.has(request.secret)) {
    return { ...base, decision: { kind: "deny", reason: "secret_used" } };
  }
  if (approval === undefined) return "ask";
  if (approval.kind === "deny") return { ...base, decision: { kind: "deny", reason: "rejected" } };
  return {
    ...base,
    decision: { kind: "allow" },
    effect: { kind: "connect", permissions: approval.permissions },
    consumeSecret: request.secret,
  };
}

export async function digest(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  try {
    const result = await crypto.subtle.digest("SHA-256", bytes);
    return bytesToHex(new Uint8Array(result));
  } finally {
    bytes.fill(0);
  }
}

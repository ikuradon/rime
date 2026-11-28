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

/** Shared mode binds the validated wire envelope before interpreting its method. */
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
    const envelope: unknown = JSON.parse(plaintext);
    if (!isRecord(envelope)) throw new NoReply();
    // Wasm rejected duplicate fields and validated the string arguments.
    const operation = JSON.stringify({ method: envelope["method"], params: envelope["params"] });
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

export function proposal(
  signerKey: string,
  identity: RequestIdentity,
  parsed: DecodedRequest,
  snapshot: PermissionSnapshot,
  approval: Approval | undefined,
  denySpentSecret: boolean,
  prior: DecisionRecord | undefined,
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
  if (request.signer !== signerKey)
    return { ...base, decision: { kind: "deny", reason: "wrong_signer" } };
  if (prior !== undefined)
    return prior.requestHash === identity.requestHash
      ? { ...prior, ...identity }
      : { ...base, decision: { kind: "deny", reason: "request_id_reused" } };
  if (denySpentSecret || (request.secret !== null && !snapshot.secrets.has(request.secret))) {
    return { ...base, decision: { kind: "deny", reason: "secret_used" } };
  }
  if (decision.kind === "ask" && approval === undefined) return "ask";
  if (approval?.kind === "deny") return { ...base, decision: { kind: "deny", reason: "rejected" } };
  let granted: Permissions | undefined;
  if (decision.kind === "ask") granted = approval?.permissions;
  else if (request.secret !== null) granted = client?.permissions;
  return {
    ...base,
    decision: { kind: "allow" },
    ...(granted === undefined ? {} : { effect: { kind: "connect", permissions: granted } }),
    ...(request.secret === null ? {} : { consumeSecret: request.secret }),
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

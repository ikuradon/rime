import type { ClientSessionList, OutboundJob, UnsignedNostrEvent } from "@rime/api-types";
import type { DeviceShare } from "../account/wasm.ts";
import { ApiFailure } from "../api/index.ts";
import { isApiError } from "./jobs.ts";
import { once, openShare, type Answer, type Carry, type MethodContext } from "./methods.ts";
import { NIP46_KIND, NoReply } from "./request.ts";
import { fromWire, signingParts, type SignerWasm } from "./wasm.ts";

export interface ConversationContext extends MethodContext {
  signerKey: string;
}

type SignerKey = Extract<ReturnType<SignerWasm["ecdhComplete"]>, { purpose: "signer" }>;

export async function withConversation<T>(
  context: ConversationContext,
  job: OutboundJob,
  client: string,
  action: (share: DeviceShare, key: SignerKey) => Promise<T>,
): Promise<T> {
  const { wasm, signerKey } = context;
  const share = await openShare(context, job.signer_pair, "signer", signerKey);
  try {
    const key = wasm.ecdhComplete(share, client, fromWire(job.signer_ecdh));
    try {
      if (key.purpose !== "signer") throw new NoReply();
      return await action(share, key);
    } finally {
      key.free();
    }
  } finally {
    share.free();
  }
}

export function complete(
  context: ConversationContext,
  job: OutboundJob,
  client: string,
  id: string,
  answer: Answer,
  share: DeviceShare,
  key: SignerKey,
): Promise<{ kind: "completed"; eventId: string }> {
  const response = encryptedResponse(context, job, client, id, answer, key);
  return completeResponse(context, job, client, answer, share, response);
}

export function encryptedResponse(
  { jobs: { api }, wasm, signerKey }: ConversationContext,
  job: OutboundJob,
  client: string,
  id: string,
  answer: Answer,
  key: SignerKey,
): UnsignedNostrEvent {
  const payload = responseBody(wasm, id, answer);
  if (api.now() >= job.lease.expires_at || api.now() >= job.deadline) throw new NoReply();
  return {
    kind: NIP46_KIND,
    pubkey: signerKey,
    tags: [["p", client]],
    created_at: api.now(),
    content: wasm.nip44EncryptNip46(key, payload),
  };
}

export async function completeResponse(
  { jobs, wasm }: ConversationContext,
  job: OutboundJob,
  client: string,
  answer: Answer,
  share: DeviceShare,
  response: UnsignedNostrEvent,
  carry: Carry = once,
): Promise<{ kind: "completed"; eventId: string }> {
  const { api } = jobs;
  const session = "session" in answer ? answer.session : undefined;
  const signed = {
    lease: job.lease,
    response,
    ...signingParts(wasm, share, response, job.signer_commitment),
    ...(session === undefined ? {} : { session }),
  };
  try {
    const reply = await carry(() => jobs.complete(job.job_id, signed));
    if (reply.event_id !== wasm.eventId(response)) throw new ApiFailure("invalid_response");
    return { kind: "completed", eventId: reply.event_id };
  } catch (error) {
    if (session?.begin && isApiError(error, "conflict")) {
      const { sessions } = await api.request<ClientSessionList>("GET", "/v1/sessions");
      if (
        sessions.some(
          (row) =>
            row.client_key === client &&
            row.signer_key === response.pubkey &&
            row.state === "blocked",
        )
      )
        throw new NoReply();
      // A new lease is required to use any changed generation.
    }
    throw error;
  }
}

function responseBody(wasm: SignerWasm, id: string, answer: Answer): string {
  try {
    return "result" in answer
      ? wasm.nip46Response(id, answer.result)
      : wasm.nip46Response(id, undefined, answer.error);
  } catch {
    if ("session" in answer && answer.session !== undefined) throw new NoReply();
    return wasm.nip46Response(id, undefined, "response_too_large");
  }
}

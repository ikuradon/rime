import type {
  EnrollmentMessage,
  EnrollmentReply,
  EnrollmentSpec,
  EnrollmentTicket,
} from "@rime/api-types";
import { ApiFailure, opId, type DurableRequests } from "../api/index.ts";
import type { JsShareStore } from "../storage/index.ts";
import type { AccountWasm, EnrollmentResult } from "./wasm.ts";

export const purposes = ["user", "signer"] as const;
export const utf8 = new TextEncoder();
export const text = new TextDecoder("utf-8", { fatal: true });

export function encode(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (byte) => String.fromCodePoint(byte)).join(""))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

export function decode(value: string): Uint8Array {
  if (!/^[a-zA-Z0-9_-]*$/u.test(value)) throw new ApiFailure("invalid_response");
  try {
    const bytes = Uint8Array.from(
      atob(value.replaceAll("-", "+").replaceAll("_", "/")),
      (c) => c.codePointAt(0) ?? 0,
    );
    if (encode(bytes) !== value) throw new ApiFailure("invalid_response");
    return bytes;
  } catch {
    throw new ApiFailure("invalid_response");
  }
}

export function invalidReply(): never {
  throw new ApiFailure("invalid_response");
}

function hasStep<Step extends EnrollmentReply["step"]>(
  reply: EnrollmentReply,
  step: Step,
): reply is Extract<EnrollmentReply, { step: Step }> {
  return reply?.step === step;
}

export function messages(id: string): string {
  return `/v1/enrollments/${id}/messages`;
}

export function start(
  requests: DurableRequests,
  id: string,
  spec: EnrollmentSpec,
): Promise<EnrollmentTicket> {
  return requests.post(id, "/v1/enrollments", () => ({ op_id: id, spec }));
}

export function message<Step extends EnrollmentReply["step"]>(
  requests: DurableRequests,
  enrollment: string,
  id: string,
  body: () => EnrollmentMessage | Promise<EnrollmentMessage>,
  step: Step,
): Promise<Extract<EnrollmentReply, { step: Step }>> {
  return requests.post<EnrollmentReply>(id, messages(enrollment), body).then((reply) => {
    if (!hasStep(reply, step)) invalidReply();
    return reply;
  });
}

export class StorageCheck {
  private challenge = opId();
  private answer = opId();

  async activate(
    wasm: AccountWasm,
    requests: DurableRequests,
    enrollment: string,
    result: EnrollmentResult,
    store: JsShareStore,
  ): Promise<string> {
    const share = result.share;
    const binding = result.binding;
    try {
      const active = await this.answerChallenge(wasm, requests, enrollment, share, binding, store);
      if (active.pair_id !== share.pairId) invalidReply();
      await this.clear(requests);
      return share.pairId;
    } catch (error) {
      if (error instanceof ApiFailure && ["check_failed", "conflict"].includes(error.code)) {
        await this.clear(requests);
        this.challenge = opId();
        this.answer = opId();
      }
      throw error;
    } finally {
      binding.free();
      share.free();
    }
  }

  private async answerChallenge(
    wasm: AccountWasm,
    requests: DurableRequests,
    enrollment: string,
    share: EnrollmentResult["share"],
    binding: EnrollmentResult["binding"],
    store: JsShareStore,
  ): Promise<Extract<EnrollmentReply, { step: "active" }>> {
    if (await requests.has(this.answer)) {
      return message(requests, enrollment, this.answer, invalidReply, "active");
    }
    const challenge = await requests.post<EnrollmentReply>(
      this.challenge,
      messages(enrollment),
      () =>
        ({
          step: "storage_challenge",
          op_id: this.challenge,
        }) satisfies EnrollmentMessage,
    );
    if (challenge?.step === "active") return challenge;
    if (challenge?.step !== "storage_challenge") invalidReply();
    return message(
      requests,
      enrollment,
      this.answer,
      async () => ({
        step: "storage_check",
        challenge_id: challenge.challenge_id,
        check: await respond(wasm, share, store, binding, decode(challenge.challenge)),
      }),
      "active",
    );
  }

  async clear(requests: DurableRequests): Promise<void> {
    await requests.complete(this.answer);
    await requests.complete(this.challenge);
  }
}

async function respond(
  wasm: AccountWasm,
  share: EnrollmentResult["share"],
  store: JsShareStore,
  binding: EnrollmentResult["binding"],
  challenge: Uint8Array,
): Promise<string> {
  try {
    return encode(await wasm.storeAndRespond(share, store, binding, challenge));
  } catch {
    throw new ApiFailure("storage_failed");
  }
}

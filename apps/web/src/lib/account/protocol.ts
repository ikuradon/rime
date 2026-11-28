import type { EnrollmentReply, EnrollmentSpec, EnrollmentTicket } from "@rime/api-types";
import { ApiFailure, opId, type DurableRequests } from "../api/index.ts";
import type { PublicOperation } from "../api/durable.ts";
import type { JsShareStore } from "../storage/index.ts";
import { checked, expectStep, isReply, isTicket } from "./responses.ts";
import type { AccountWasm, EnrollmentMaterial } from "./wasm.ts";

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

export function messages(id: string): string {
  return `/v1/enrollments/${id}/messages`;
}

export async function start(
  requests: DurableRequests,
  id: string,
  spec: EnrollmentSpec,
): Promise<EnrollmentTicket> {
  return checked(await requests.post(id, "/v1/enrollments", () => ({ op_id: id, spec })), isTicket);
}

export function message<Step extends EnrollmentReply["step"]>(
  requests: DurableRequests,
  enrollment: string,
  id: string,
  body: () => PublicOperation | Promise<PublicOperation>,
  step: Step,
): Promise<Extract<EnrollmentReply, { step: Step }>> {
  return requests.post(id, messages(enrollment), body).then((reply) => expectStep(reply, step));
}

export class StorageCheck {
  private challenge = opId();
  private answer = opId();

  async activate(
    wasm: AccountWasm,
    requests: DurableRequests,
    enrollment: string,
    { share, binding }: EnrollmentMaterial,
    store: JsShareStore,
    guard?: () => Promise<void>,
  ): Promise<string> {
    try {
      const active = await this.answerChallenge(
        wasm,
        requests,
        enrollment,
        share,
        binding,
        store,
        guard,
      );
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
    }
  }

  private async answerChallenge(
    wasm: AccountWasm,
    requests: DurableRequests,
    enrollment: string,
    share: EnrollmentMaterial["share"],
    binding: EnrollmentMaterial["binding"],
    store: JsShareStore,
    guard: (() => Promise<void>) | undefined,
  ): Promise<Extract<EnrollmentReply, { step: "active" }>> {
    if (await requests.has(this.answer)) {
      if (guard !== undefined) await guard();
      return message(requests, enrollment, this.answer, invalidReply, "active");
    }
    const challenge = checked(
      await requests.post(
        this.challenge,
        messages(enrollment),
        () =>
          ({
            step: "storage_challenge",
            op_id: this.challenge,
          }) satisfies PublicOperation,
      ),
      isReply,
    );
    if (challenge.step === "active") return challenge;
    if (challenge.step !== "storage_challenge") invalidReply();
    // The challenge may arrive after the generation closed: nothing is written or posted then.
    if (guard !== undefined) await guard();
    return message(
      requests,
      enrollment,
      this.answer,
      async () => {
        // The answer is made from a fresh read of the open generation, right before it writes.
        if (guard !== undefined) await guard();
        const check = await respond(wasm, share, store, binding, decode(challenge.challenge));
        if (guard !== undefined) await guard();
        return { step: "storage_check", challenge_id: challenge.challenge_id, check };
      },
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
  share: EnrollmentMaterial["share"],
  store: JsShareStore,
  binding: EnrollmentMaterial["binding"],
  challenge: Uint8Array,
): Promise<string> {
  try {
    return encode(await wasm.storeAndRespond(share, store, binding, challenge));
  } catch {
    throw new ApiFailure("storage_failed");
  }
}

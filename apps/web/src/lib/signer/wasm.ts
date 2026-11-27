import type { NostrEvent, UnsignedNostrEvent } from "@rime/api-types";
import { decode as fromWire, encode } from "../account/protocol.ts";
import type { AccountWasm, DeviceShare } from "../account/wasm.ts";
import { isRecord } from "../api/error.ts";
import type { Nip46Request } from "../policy/index.ts";

interface Handle {
  free(): void;
}

export interface SignerConversation extends Handle {
  readonly purpose: "signer";
  responseBinding(
    account: string,
    signer: string,
    client: string,
    plaintext: string,
  ): {
    request_key: string;
    request_digest: string;
  };
}

interface UserConversation extends Handle {
  readonly purpose: "user";
}

export interface SignerWasm {
  DeviceShare: AccountWasm["DeviceShare"];
  SigningRound: {
    commit(share: DeviceShare): Handle & {
      commitment(): Uint8Array;
      signEvent(event: UnsignedNostrEvent, serverCommitment: Uint8Array): Uint8Array;
    };
  };
  eventId(event: UnsignedNostrEvent): string;
  verifySignature(
    event: UnsignedNostrEvent,
    expected: string,
    id: string,
    signature: string,
  ): NostrEvent;
  ecdhComplete(
    share: DeviceShare,
    peer: string,
    partial: Uint8Array,
  ): SignerConversation | UserConversation;
  nip44EncryptNip46(key: SignerConversation, input: string): string;
  nip44DecryptNip46(key: SignerConversation, input: string): string;
  nip44EncryptRpc(key: UserConversation, input: string): string;
  nip44DecryptRpc(key: UserConversation, input: string): string;
  nip04Encrypt(key: UserConversation, input: string): string;
  nip04Decrypt(key: UserConversation, input: string): string;
  // Throws an Error with an optional id, as declared by the P3 runtime.
  parseNip46Request(input: string, user: string): Nip46Request;
  nip46Response(id: string, result?: string, error?: string): string;
  isNip04Content(input: string): boolean;
}

export type DecodedRequest = { id: string; request: Nip46Request } | { id: string; error: string };

export function parseRequest(
  wasm: SignerWasm,
  plaintext: string,
  user: string,
): DecodedRequest | undefined {
  try {
    const request = wasm.parseNip46Request(plaintext, user);
    return { id: request.id, request };
  } catch (error) {
    if (isRecord(error) && typeof error["id"] === "string") {
      return { id: error["id"], error: "invalid_request" };
    }
    return undefined;
  }
}

export { fromWire };

function toWire(value: Uint8Array): string {
  try {
    return encode(value);
  } finally {
    value.fill(0);
  }
}

export function signingParts(
  wasm: SignerWasm,
  share: DeviceShare,
  event: UnsignedNostrEvent,
  commitment: string,
): { device_commitment: string; signature_share: string } {
  const round = wasm.SigningRound.commit(share);
  try {
    return {
      device_commitment: toWire(round.commitment()),
      signature_share: toWire(round.signEvent(event, fromWire(commitment))),
    };
  } finally {
    round.free();
  }
}

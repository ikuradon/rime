import type { UnsignedNostrEvent } from "@rime/api-types";

/** The discriminants emitted by the P3 WASM NIP-46 parser. */
export type Nip46Method =
  | "connect"
  | "get_public_key"
  | "ping"
  | "sign_event"
  | "nip44_encrypt"
  | "nip44_decrypt"
  | "nip04_encrypt"
  | "nip04_decrypt"
  | "switch_relays"
  | "logout";

export type Nip46Request = { id: string } & (
  | {
      method: "connect";
      signer: string;
      secret: string | null;
      requestedPermissions: string | null;
      metadata: { name: string | null; url: string | null; image: string | null } | null;
    }
  | { method: "sign_event"; event: UnsignedNostrEvent }
  | { method: "nip44_encrypt" | "nip04_encrypt"; peer: string; plaintext: string }
  | { method: "nip44_decrypt" | "nip04_decrypt"; peer: string; ciphertext: string }
  | { method: "get_public_key" | "ping" | "switch_relays" | "logout" | "unsupported" }
);

export interface Permissions {
  readonly methods: readonly Nip46Method[];
  readonly kinds: readonly { readonly from: number; readonly to: number }[];
}

export interface ClientRecord {
  readonly connected: boolean;
  readonly blocked: boolean;
  readonly permissions: Permissions;
}

export type Decision = { kind: "allow" } | { kind: "deny"; reason: string } | { kind: "ask" };

/** Evaluate a request against a client from a successful permission-log catch-up. */
export function decide(client: ClientRecord | undefined, request: Nip46Request): Decision {
  const { method } = request;
  if (client?.blocked === true) return { kind: "deny", reason: "blocked" };
  if (method === "unsupported") return { kind: "deny", reason: "unsupported" };
  if (method === "connect") return client?.connected === true ? { kind: "allow" } : { kind: "ask" };
  if (method === "logout") return { kind: "allow" };
  if (method === "sign_event" && request.event.kind === 24133)
    return { kind: "deny", reason: "reserved_kind" };
  if (client?.connected !== true) return { kind: "deny", reason: "not_connected" };
  if (!client.permissions.methods.includes(method))
    return { kind: "deny", reason: "method_not_permitted" };
  if (
    method === "sign_event" &&
    !client.permissions.kinds.some(
      ({ from, to }) => from <= request.event.kind && request.event.kind <= to,
    )
  ) {
    return { kind: "deny", reason: "kind_not_permitted" };
  }
  return { kind: "allow" };
}

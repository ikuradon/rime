import { randomUUID } from "node:crypto";
import { v2 as nip44 } from "nostr-tools/nip44";
import { parseBunkerInput } from "nostr-tools/nip46";
import { Relay } from "nostr-tools/relay";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  validateEvent,
  verifyEvent,
} from "nostr-tools/pure";
import type { EventTemplate } from "nostr-tools/core";

/** A plain event of `kind`, enough for the signer to decide whether to ask. */
export function kindDraft(kind: number): EventTemplate {
  return {
    kind,
    content: kind === 0 ? "{}" : "journey",
    tags: [],
    created_at: Math.floor(Date.now() / 1000),
  };
}

function received(
  event: Parameters<typeof verifyEvent>[0],
  conversation: Uint8Array,
): { id: string; result: string } | undefined {
  if (!verifyEvent(event)) return undefined;
  const value: unknown = JSON.parse(nip44.decrypt(event.content, conversation));
  if (
    value === null ||
    typeof value !== "object" ||
    !("id" in value) ||
    typeof value.id !== "string"
  )
    return undefined;
  const result = "result" in value && typeof value.result === "string" ? value.result : "";
  return { id: value.id, result };
}

function verifies(result: string | undefined, draft: EventTemplate, publicKey: string): boolean {
  if (result === undefined || result === "") return false;
  try {
    const event: unknown = JSON.parse(result);
    // nostr-tools validates the complete wire event, including its hash and signature.
    return (
      typeof event === "object" &&
      event !== null &&
      validateEvent(event) &&
      "sig" in event &&
      typeof event.sig === "string" &&
      "id" in event &&
      typeof event.id === "string" &&
      event.pubkey === publicKey &&
      event.kind === draft.kind &&
      event.created_at === draft.created_at &&
      event.content === draft.content &&
      event.tags.length === 0 &&
      verifyEvent({ ...event, id: event.id, sig: event.sig })
    );
  } catch {
    return false;
  }
}

async function subscribeReplies(
  relayUrl: string,
  signer: string,
  key: string,
  conversation: Uint8Array,
  replies: Map<string, Map<string, string>>,
) {
  const relay = await Relay.connect(relayUrl);
  const ready = Promise.withResolvers<void>();
  const sub = relay.subscribe([{ kinds: [24_133], authors: [signer], "#p": [key] }], {
    oneose: () => {
      ready.resolve();
    },
    onclose: () => {
      ready.reject(new Error("The Relay subscription closed before EOSE"));
    },
    onevent: (event) => {
      const value = received(event, conversation);
      if (value === undefined) return;
      const seen = replies.get(value.id) ?? new Map<string, string>();
      seen.set(event.id, value.result);
      replies.set(value.id, seen);
    },
  });

  return {
    relay,
    ready: ready.promise,
    close() {
      sub.close();
      relay.close();
    },
  };
}

/** The address without the ticket (`t`) that a bunker URI adds. Any other difference stays. */
function withoutTicket(relay: string): string {
  return relay.replace(/\?t=[0-9a-f]{64}$/u, "");
}

// oxlint-disable-next-line eslint/max-lines-per-function -- The request and response subscription share a NIP-44 session.
export async function c3Client(uri: string, relayUrl: string) {
  const pointer = await parseBunkerInput(uri);
  // The app keeps the address as the URI has it: without the ticket the relay refuses a new app.
  const address = pointer?.relays.find((relay) => withoutTicket(relay) === relayUrl);
  if (
    pointer === null ||
    pointer.secret === null ||
    pointer.secret === "" ||
    address === undefined
  ) {
    throw new Error("The product did not issue a bunker invite for the local Relay");
  }
  const { pubkey: signer } = pointer;
  const secret = generateSecretKey();
  const key = getPublicKey(secret);
  const conversation = nip44.utils.getConversationKey(secret, signer);
  const replies = new Map<string, Map<string, string>>();
  let transport = await subscribeReplies(address, signer, key, conversation, replies);

  async function send(method: string, params: string[], id: string = randomUUID()) {
    const content = nip44.encrypt(JSON.stringify({ id, method, params }), conversation);
    await transport.relay.publish(
      finalizeEvent(
        {
          kind: 24_133,
          tags: [["p", signer]],
          created_at: Math.floor(Date.now() / 1000),
          content,
        },
        secret,
      ),
    );
    return id;
  }

  return {
    key,
    signer,
    ready: transport.ready,
    async reconnect() {
      transport.close();
      transport = await subscribeReplies(address, signer, key, conversation, replies);
      await transport.ready;
    },
    /** `perms`: what the app asks for; null leaves it out. `from`: a URI other than the first one. */
    connect: (perms: string | null = "sign_event:1", from: string = uri) =>
      send("connect", [
        signer,
        new URL(from).searchParams.get("secret") ?? "",
        ...(perms === null ? [] : [perms]),
      ]),
    /** Asks for a signature of any kind; the answer may need an approval. */
    async askKind(kind: number) {
      await send("sign_event", [JSON.stringify(kindDraft(kind))]);
    },
    async sign(content: string, kind = 1) {
      const draft = { kind, content, tags: [], created_at: Math.floor(Date.now() / 1000) };
      const id = await send("sign_event", [JSON.stringify(draft)]);
      return { id, draft };
    },
    replay: ({ id, draft }: { id: string; draft: EventTemplate }) =>
      send("sign_event", [JSON.stringify(draft)], id),
    count: (id: string) => replies.get(id)?.size ?? 0,
    connected: (id: string) => replies.get(id)?.values().next().value === "ack",
    responseId: (id: string) => replies.get(id)?.keys().next().value,
    verified(id: string, draft: EventTemplate, publicKey: string) {
      return verifies(replies.get(id)?.values().next().value, draft, publicKey);
    },
    close() {
      transport.close();
    },
  };
}

import type { EventTemplate } from "nostr-tools/core";
import { BunkerSigner, createNostrConnectURI } from "nostr-tools/nip46";
import { generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { kindDraft } from "./c3-client.ts";

/** A nostr-tools client that starts the connection with its own nostrconnect:// code. */
export function nostrConnectClient() {
  const secret = generateSecretKey();
  const key = getPublicKey(secret);
  return {
    key,
    code: (relays: string[]) =>
      createNostrConnectURI({
        clientPubkey: key,
        relays,
        secret: "one-time-secret",
        name: "Journey client",
        // Names no kind, as some clients do.
        perms: ["sign_event"],
      }),
    /** Subscribes at once and settles when the signer answers with the secret of the code. */
    async listen(uri: string) {
      // The switch_relays request that nostr-tools adds by itself has its own cases in c2-shared-e2e.
      const signer = await BunkerSigner.fromURI(secret, uri, { skipSwitchRelays: true }, 60_000);
      return {
        /** Resolves to the author of a verified signature over exactly this draft. */
        async author(draft: EventTemplate): Promise<string | undefined> {
          const event = await signer.signEvent(draft);
          return verifyEvent(event) && event.content === draft.content ? event.pubkey : undefined;
        },
        /** Asks for a signature of any kind; the answer may need an approval, so it is not awaited. */
        askKind(kind: number): void {
          signer.signEvent(kindDraft(kind)).catch(() => {});
        },
        close: () => signer.close(),
      };
    },
  };
}

/** The first answer to a REQ over the URL as written (nostr-tools drops a trailing slash). */
export async function firstRelayAnswer(url: string): Promise<unknown> {
  const socket = new WebSocket(url);
  const answer = Promise.withResolvers<unknown>();
  socket.addEventListener("open", () => {
    socket.send('["REQ","s",{"kinds":[24133]}]');
  });
  socket.addEventListener("message", ({ data }) => {
    answer.resolve(data);
  });
  socket.addEventListener("error", () => {
    answer.reject(new Error("The Relay refused the WebSocket"));
  });
  try {
    return await answer.promise;
  } finally {
    socket.close();
  }
}

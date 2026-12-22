import { BunkerSigner, parseBunkerInput } from "nostr-tools/nip46";
import { generateSecretKey, verifyEvent } from "nostr-tools/pure";

/** An app that uses nostr-tools as published: it pastes the bunker URI and asks for signatures of any kind. */
export async function bunkerApp(uri: string) {
  const pointer = await parseBunkerInput(uri);
  if (pointer === null) throw new Error("The product did not issue a bunker URI");
  const signer = BunkerSigner.fromBunker(generateSecretKey(), pointer);
  await signer.connect();
  return {
    /** Resolves to "signed", or to the error the signer answered with. */
    async sign(kind: number, content: string): Promise<string> {
      const draft = { kind, content, tags: [], created_at: Math.floor(Date.now() / 1000) };
      try {
        return verifyEvent(await signer.signEvent(draft)) ? "signed" : "bad signature";
      } catch (error) {
        return String(error);
      }
    },
    close: () => signer.close(),
  };
}

// Checks crates/rime-core/tests/fixtures/interop.json (written by rime-core's
// `write_interop_fixture`) with nostr-tools, which uses @noble/curves and
// shares no code with rime-core.
import { readFileSync } from "node:fs";
import { hexToBytes, bytesToHex } from "nostr-tools/utils";
import { verifyEvent, getEventHash, getPublicKey, type NostrEvent } from "nostr-tools/pure";
import * as nip04 from "nostr-tools/nip04";
import * as nip44 from "nostr-tools/nip44";
import * as nip19 from "nostr-tools/nip19";
import { describe, expect, test } from "vite-plus/test";

interface Message {
  plaintext: string;
  ciphertext: string;
}

interface Fixture {
  user_pubkey: string;
  signer_pubkey: string;
  events: NostrEvent[];
  peer_secret: string;
  nip44_conversation_key: string;
  nip44: Message[];
  nip04: Message[];
  imported: Imported[];
}

interface Imported {
  nsec: nip19.NSec;
  npub: string;
  odd_y: boolean;
  event: NostrEvent;
}

const path = new URL("../../../crates/rime-core/tests/fixtures/interop.json", import.meta.url);
// eslint-disable-next-line typescript/no-unsafe-type-assertion -- fixture written by rime-core with this shape
const fixture = JSON.parse(readFileSync(path, "utf8")) as Fixture;
const peerSecret = hexToBytes(fixture.peer_secret);

describe("FROST 2-of-2 signatures", () => {
  test.each(fixture.events)("event $kind verifies", (event) => {
    expect(getEventHash(event)).toBe(event.id);
    expect(verifyEvent({ ...event })).toBe(true);
  });

  test("events are signed by A (kind 1) and B (kind 24133)", () => {
    const authors = fixture.events.map((e) => [e.kind, e.pubkey]);
    expect(authors).toContainEqual([1, fixture.user_pubkey]);
    expect(authors).toContainEqual([24133, fixture.signer_pubkey]);
  });

  test.each(fixture.events)("event $kind with changed content does not verify", (event) => {
    expect(verifyEvent({ ...event, content: `${event.content}!` })).toBe(false);
  });
});

describe("cooperative ECDH", () => {
  test("NIP-44 conversation key matches single-key ECDH", () => {
    const key = nip44.v2.utils.getConversationKey(peerSecret, fixture.user_pubkey);
    expect(bytesToHex(key)).toBe(fixture.nip44_conversation_key);
  });

  test.each(fixture.nip44)("NIP-44 decrypts $plaintext", ({ plaintext, ciphertext }) => {
    const key = nip44.v2.utils.getConversationKey(peerSecret, fixture.user_pubkey);
    expect(nip44.v2.decrypt(ciphertext, key)).toBe(plaintext);
  });

  test.each(fixture.nip04)("NIP-04 decrypts $plaintext", ({ plaintext, ciphertext }) => {
    expect(nip04.decrypt(peerSecret, fixture.user_pubkey, ciphertext)).toBe(plaintext);
  });

  test("peer key is not the user key", () => {
    expect(getPublicKey(peerSecret)).not.toBe(fixture.user_pubkey);
  });
});

describe("imported nsec", () => {
  test("covers an even and an odd y", () => {
    expect(fixture.imported.map((i) => i.odd_y)).toEqual([false, true]);
  });

  test.each(fixture.imported)("odd y $odd_y: signed under the original npub", (imported) => {
    const decoded = nip19.decode(imported.nsec);
    expect(decoded.type).toBe("nsec");
    const pubkey = getPublicKey(decoded.data);
    expect(nip19.npubEncode(pubkey)).toBe(imported.npub);
    expect(imported.event.pubkey).toBe(pubkey);
    expect(getEventHash(imported.event)).toBe(imported.event.id);
    expect(verifyEvent({ ...imported.event })).toBe(true);
    expect(verifyEvent({ ...imported.event, content: `${imported.event.content}!` })).toBe(false);
  });
});

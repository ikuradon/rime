// 観測の試験の共通部品: 送信口の差し替え（実際にはどこへも送らない）と、送ってはいけないものの見本。
import type { BrowserOptions } from "@sentry/browser";
import type { Sink } from "./sink.ts";
import type { ObsRecord } from "./validate.ts";

export const DSN = "https://publickey@sentry.example.invalid/7";

/** スタックのファイル名として既知の、自アプリのファイル（SW のスクリプト）。 */
const FILES: ReadonlySet<string> = new Set(["service-worker.js"]);
export const KNOWN_FILES = { known: (): ReadonlySet<string> => FILES };

/** 送信の封筒（ヘッダと全アイテム）を JSON にして集める送信口。 */
export function capturingTransport(sent: string[]): NonNullable<BrowserOptions["transport"]> {
  return () => ({
    send: (envelope) => {
      sent.push(JSON.stringify(envelope));
      return Promise.resolve({ statusCode: 200 });
    },
    flush: () => Promise.resolve(true),
  });
}

/** 受け取った記録をそのまま溜める Sink。 */
export function recordingSink(records: ObsRecord[] = []): Sink & { records: ObsRecord[] } {
  return {
    records,
    capture: (record) => {
      records.push(record);
    },
    flush: () => Promise.resolve(true),
  };
}

const HEX32 = "9f".repeat(32);
const B64 = "AqKlMnOpQrStUvWxYz0123456789abcdefGHIJKLMNOPQRSTUV";

/** 送ってはいけないもの。値は偽物で、先頭の目印（canary）で封筒の中を検索する。 */
export const FORBIDDEN: readonly { name: string; canary: string; text: string }[] = [
  {
    name: "device share",
    canary: "canary-share-0001",
    text: `{"device_share":"canary-share-0001-${B64}"}`,
  },
  { name: "device key", canary: HEX32, text: `device_key=${HEX32}` },
  { name: "nsec", canary: "nsec1canarynsec0002", text: `nsec1canarynsec0002${"q".repeat(40)}` },
  {
    name: "recovery kit",
    canary: "canary-recovery-kit-0003",
    text: `recovery kit canary-recovery-kit-0003 ${B64}`,
  },
  { name: "nonce", canary: "canary-nonce-0004", text: `nonce=canary-nonce-0004` },
  {
    name: "event body and content",
    canary: "canary-content-0005",
    text: `{"kind":1,"content":"canary-content-0005 hello","tags":[]}`,
  },
  {
    name: "NIP-44 / NIP-04 plaintext",
    canary: "canary-plaintext-0006",
    text: `{"method":"sign_event","params":["canary-plaintext-0006"]}`,
  },
  {
    name: "NIP-44 / NIP-04 ciphertext",
    canary: "canary-ciphertext-0007",
    text: `Aq-canary-ciphertext-0007-${B64}${B64}?iv=canaryiv0007`,
  },
  {
    name: "bunker URI secret",
    canary: "canary-bunker-0008",
    text: `bunker://${HEX32}?relay=wss%3A%2F%2Frelay.example.invalid&secret=canary-bunker-0008`,
  },
  {
    name: "nostrconnect secret",
    canary: "canary-connect-0009",
    text: `nostrconnect://${HEX32}?secret=canary-connect-0009`,
  },
  {
    name: "invite code",
    canary: "canary-invite-0010",
    text: `rime-pair:canary-invite-0010${B64}${B64}`,
  },
  {
    name: "pairing secret",
    canary: "canary-pairing-0011",
    text: `{"pairing_secret":"canary-pairing-0011"}`,
  },
  {
    name: "session token",
    canary: "canary-session-0012",
    text: `session_token=canary-session-0012`,
  },
  {
    name: "HTTP auth signature",
    canary: "canary-auth-0013",
    text: `Authorization: Nostr canary-auth-0013${B64}`,
  },
  {
    name: "push subscription endpoint",
    canary: "push.example.invalid",
    text: `https://push.example.invalid/wpush/v2/canary-endpoint-0014${B64}`,
  },
  {
    name: "push subscription keys",
    canary: "canary-p256dh-0015",
    text: `{"p256dh":"canary-p256dh-0015${B64}","auth":"canary-auth-key-0015"}`,
  },
  { name: "IP address", canary: "203.0.113.77", text: `client ip 203.0.113.77` },
  {
    name: "URL query and fragment",
    canary: "canary-query-0017",
    text: `https://app.example.invalid/confirm?account=canary-query-0017#frag-canary-0017`,
  },
];

export const ALL_FORBIDDEN_TEXT = FORBIDDEN.map(({ text }) => text).join(" | ");

export function sentEnvelopes(sent: readonly string[]): unknown[] {
  return sent.map((entry) => JSON.parse(entry) as unknown);
}

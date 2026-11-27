// Independent SAS v1 vector producer. Node's OpenSSL-backed secp256k1,
// SHA-256, HKDF and HMAC do not call rime-core or its WASM build.
import { createECDH, createHash, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";

const domain = "rime/sas/v1";
const scalar = (n: number) => n.toString(16).padStart(64, "0");

const cases = [
  {
    sourceUrl: "https://PAIRING.example:8443/a/path",
    sidHex: "00112233445566778899aabbccddeeff",
    account: "0123456789abcdef".repeat(4),
    device1: scalar(1),
    device2: scalar(2),
    ephemeral1: scalar(5),
    ephemeral2: scalar(6),
    nonce1: "42".repeat(32),
    nonce2: "77".repeat(32),
  },
  {
    sourceUrl: "https://Bücher.example:443/pairing",
    sidHex: "9d8c7b6a5948372615041322110f0e0d",
    account: "fedcba9876543210".repeat(4),
    device1: scalar(9),
    device2: scalar(10),
    ephemeral1: scalar(11),
    ephemeral2: scalar(15),
    nonce1: "32".repeat(32),
    nonce2: "91".repeat(32),
  },
];

const originInputs = [
  "https://EXAMPLE.test/path?query#fragment",
  "https://example.test:65535",
  "https://Bücher.example",
  "https://127.0.0.1:8443",
  "https://0.0.0.0",
  "https://[2001:0db8:0:0:0:0:0:1]:8443/path",
  "https://[::]",
  "https://[::1]",
  "https://[2001:db8::]",
  "https://[1:0:0:2:0:0:3:4]",
  "https://[1:0:0:2:0:0:0:3]",
  "https://[1:2:3:4:5:6:0:8]",
  "https://[1:2:3:4:5:6:7:8]",
  "https://[::ffff:192.0.2.1]",
  "https://localhost:1",
  "https://3host.example",
  `https://${"a".repeat(63)}.test`,
  `https://${"a.".repeat(507)}ab`,
];

const rejectedOrigins = [
  "http://example.test",
  "HTTPS://example.test",
  "https://EXAMPLE.test",
  "https://example.test/",
  "https://example.test/path",
  "https://example.test?x=1",
  "https://example.test#fragment",
  "https://a@example.test",
  " https://example.test",
  "https://example.test ",
  "https://exam ple.test",
  "https://bücher.example",
  "https://",
  "https://-example.test",
  "https://example-.test",
  "https://example..test",
  "https://example.test.",
  "https://example_test",
  "https://example.test:",
  "https://example.test:0",
  "https://example.test:0444",
  "https://example.test:443",
  "https://example.test:65536",
  "https://example.test:+1",
  "https://example.test:abc",
  "https://127.1",
  "https://999.0.0.1",
  "https://0x7f.0.0.1",
  "https://0x7f000001",
  "https://01.2.3.4",
  "https://host.2app",
  "https://2001:db8::1",
  "https://[2001:DB8::1]",
  "https://[2001:0db8::1]",
  "https://[::ffff:192.0.2.1]",
  "https://[0:0:0:0:0:0:0:1]",
  "https://[1:2:3:4:5:6::8]",
  "https://[1:0:0:2::3:4]",
  "https://[1::2:0:0:0:3]",
  "https://[fe80::1%25eth0]",
  "https://[2001::db8::1]",
  "https://[::1",
  "https://[::1]extra",
  "https://[::1]:443",
  `https://${"a".repeat(64)}.test`,
  `https://${"a.".repeat(507)}abc`,
];

function frame(...fields: (string | Buffer)[]) {
  return Buffer.concat(
    fields.flatMap((value) => {
      const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
      const length = Buffer.alloc(4);
      length.writeUInt32BE(bytes.length);
      return [length, bytes];
    }),
  );
}

function key(secret: string) {
  const ecdh = createECDH("secp256k1");
  ecdh.setPrivateKey(secret, "hex");
  return ecdh;
}

function xOnly(ecdh: ReturnType<typeof key>) {
  return ecdh.getPublicKey(undefined, "compressed").subarray(1);
}

function sha(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest();
}

function transcript(origin: string, sid: Buffer, p1: Buffer, p2: Buffer) {
  const binding = frame(domain, "add-browser", origin, sid);
  const c1 = sha(frame("commit", binding, p1));
  const c2 = sha(frame("commit", binding, p2));
  return { c1, c2, t: sha(frame("transcript", binding, c2, c1, p2, p1)) };
}

function derive(x: Buffer, t: Buffer) {
  const expand = (label: string, size: number) =>
    Buffer.from(hkdfSync("sha256", x, t, frame(domain, label), size));
  const emoji = expand("emoji", 6);
  // Six bytes encode as eight base64 characters, one per group of six bits.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const indices = Array.from(emoji.toString("base64").slice(0, 7), (c) => alphabet.indexOf(c));
  const confirm = (side: "D1" | "D2") =>
    createHmac("sha256", expand(`mac/${side}`, 32))
      .update(frame("confirm", t, side))
      .digest();
  return {
    indices,
    confirm1: confirm("D1"),
    confirm2: confirm("D2"),
    p: expand("pairing-secret", 32),
  };
}

function negativeCases(
  { origin, sid, p1, p2 }: { origin: string; sid: Buffer; p1: Buffer; p2: Buffer },
  x: Buffer,
  c2: Buffer,
  confirm2: Buffer,
) {
  const changedOpening = Buffer.from(p2);
  changedOpening[changedOpening.length - 1] = 0;
  const otherSid = Buffer.from(sid);
  otherSid[0] = 1;
  const swappedRole = Buffer.from(p2);
  swappedRole.write("D1", 4, "ascii");
  const otherAttempt = transcript(origin, otherSid, p1, p2);
  const otherAttemptConfirm2 = derive(x, otherAttempt.t).confirm2;
  return {
    vector: {
      changedOpening: changedOpening.toString("hex"),
      swappedRole: swappedRole.toString("hex"),
      swappedRoleCommit: transcript(origin, sid, p1, swappedRole).c2.toString("hex"),
      otherSid: otherSid.toString("hex"),
      otherAttemptConfirm2: otherAttemptConfirm2.toString("hex"),
    },
    checks: {
      changedOpeningRejected: !timingSafeEqual(transcript(origin, sid, p1, changedOpening).c2, c2),
      otherAttemptMacRejected: !timingSafeEqual(otherAttemptConfirm2, confirm2),
    },
  };
}

function sasVector({ sidHex, ...inputs }: (typeof cases)[number]) {
  const origin = new URL(inputs.sourceUrl).origin;
  const sid = Buffer.from(sidHex, "hex");
  const device1 = key(inputs.device1);
  const device2 = key(inputs.device2);
  const e1 = key(inputs.ephemeral1);
  const e2 = key(inputs.ephemeral2);
  const p1 = frame(
    "D1",
    xOnly(device1),
    xOnly(e1),
    Buffer.from(inputs.nonce1, "hex"),
    inputs.account,
  );
  const p2 = frame("D2", xOnly(device2), xOnly(e2), Buffer.from(inputs.nonce2, "hex"));
  const { c1, c2, t } = transcript(origin, sid, p1, p2);
  const evenPoint = (ecdh: ReturnType<typeof key>) =>
    Buffer.concat([Buffer.from([2]), xOnly(ecdh)]);
  const x1 = e1.computeSecret(evenPoint(e2));
  const x2 = e2.computeSecret(evenPoint(e1));
  const d1 = derive(x1, t);
  const d2 = derive(x2, t);
  const negatives = negativeCases({ origin, sid, p1, p2 }, x1, c2, d2.confirm2);
  return {
    vector: {
      ...inputs,
      origin,
      sid: sid.toString("hex"),
      p1: p1.toString("hex"),
      p2: p2.toString("hex"),
      c1: c1.toString("hex"),
      c2: c2.toString("hex"),
      t: t.toString("hex"),
      indices: d1.indices,
      confirm1: d1.confirm1.toString("hex"),
      confirm2: d1.confirm2.toString("hex"),
      p: d1.p.toString("hex"),
      ...negatives.vector,
    },
    checks: {
      peersMatch:
        timingSafeEqual(x1, x2) &&
        timingSafeEqual(d1.p, d2.p) &&
        timingSafeEqual(d1.confirm1, d2.confirm1) &&
        timingSafeEqual(d1.confirm2, d2.confirm2),
      oddY: [device1, device2, e1, e2].map((k) => k.getPublicKey(undefined, "compressed")[0] === 3),
      ...negatives.checks,
    },
  };
}

export function sasFixtures() {
  const results = cases.map((input) => sasVector(input));
  return {
    fixture: {
      vectors: results.map(({ vector }) => vector),
      browserOrigins: originInputs.map((input) => new URL(input).origin),
      rejectedOrigins,
    },
    checks: results.map(({ checks }) => checks),
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(`${JSON.stringify(sasFixtures().fixture, null, 2)}\n`);
}

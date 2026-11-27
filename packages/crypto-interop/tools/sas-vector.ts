// Independent SAS v1 vector producer. Node's OpenSSL-backed secp256k1,
// SHA-256, HKDF and HMAC do not call rime-core or its WASM build.
import { createECDH, createHash, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";

const domain = "rime/sas/v1";
const sourceUrl = "https://PAIRING.example:8443/a/path";
const origin = new URL(sourceUrl).origin;
const sid = Buffer.from("00112233445566778899aabbccddeeff", "hex");
const account = "0123456789abcdef".repeat(4);
const scalar = (n: number) => n.toString(16).padStart(64, "0");
const device1 = scalar(1);
const device2 = scalar(2);
const ephemeral1 = scalar(5);
const ephemeral2 = scalar(6);
const nonce1 = Buffer.from("42".repeat(32), "hex");
const nonce2 = Buffer.from("77".repeat(32), "hex");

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

function transcript(attemptId: Buffer, p1: Buffer, p2: Buffer) {
  const binding = frame(domain, "add-browser", origin, attemptId);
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

function negativeCases(p1: Buffer, p2: Buffer, x: Buffer, c2: Buffer, confirm2: Buffer) {
  const changedOpening = Buffer.from(p2);
  changedOpening[changedOpening.length - 1] = 0;
  const otherSid = Buffer.from(sid);
  otherSid[0] = 1;
  const swappedRole = Buffer.from(p2);
  swappedRole.write("D1", 4, "ascii");
  const otherAttempt = transcript(otherSid, p1, p2);
  const otherAttemptConfirm2 = derive(x, otherAttempt.t).confirm2;
  return {
    vector: {
      changedOpening: changedOpening.toString("hex"),
      swappedRole: swappedRole.toString("hex"),
      swappedRoleCommit: transcript(sid, p1, swappedRole).c2.toString("hex"),
      otherSid: otherSid.toString("hex"),
      otherAttemptConfirm2: otherAttemptConfirm2.toString("hex"),
    },
    checks: {
      changedOpeningRejected: !timingSafeEqual(transcript(sid, p1, changedOpening).c2, c2),
      swappedRoleRejected: !swappedRole.subarray(4, 6).equals(Buffer.from("D2")),
      otherAttemptMacRejected: !timingSafeEqual(otherAttemptConfirm2, confirm2),
    },
  };
}

export function sasVector() {
  const e1 = key(ephemeral1);
  const e2 = key(ephemeral2);
  const k1 = xOnly(key(device1));
  const k2 = xOnly(key(device2));
  const p1 = frame("D1", k1, xOnly(e1), nonce1, account);
  const p2 = frame("D2", k2, xOnly(e2), nonce2);
  const { c1, c2, t } = transcript(sid, p1, p2);
  const evenPoint = (ecdh: ReturnType<typeof key>) =>
    Buffer.concat([Buffer.from([2]), xOnly(ecdh)]);
  const x1 = e1.computeSecret(evenPoint(e2));
  const x2 = e2.computeSecret(evenPoint(e1));
  const d1 = derive(x1, t);
  const d2 = derive(x2, t);
  const negatives = negativeCases(p1, p2, x1, c2, d2.confirm2);
  return {
    vector: {
      sourceUrl,
      origin,
      sid: sid.toString("hex"),
      account,
      device1,
      device2,
      ephemeral1,
      ephemeral2,
      nonce1: nonce1.toString("hex"),
      nonce2: nonce2.toString("hex"),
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
      peersMatch: timingSafeEqual(x1, x2) && timingSafeEqual(d1.p, d2.p),
      oddY: e2.getPublicKey(undefined, "compressed")[0] === 3,
      reflectedMacRejected: !timingSafeEqual(d1.confirm1, d2.confirm2),
      ...negatives.checks,
    },
  };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(`${JSON.stringify(sasVector().vector, null, 2)}\n`);
}

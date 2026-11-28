// Test-only reshare and channel calculations, independent of Rime's Rust and WASM.
import { createCipheriv, createECDH, createHash, createHmac, hkdfSync } from "node:crypto";
import { pathToFileURL } from "node:url";
import { sasFixtures } from "./sas-vector.ts";

function u16(value: number) {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16BE(value);
  return bytes;
}

function scalar(n: number) {
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32BE(n, 28);
  return bytes;
}

function key(secret: Buffer) {
  const ecdh = createECDH("secp256k1");
  ecdh.setPrivateKey(secret);
  return ecdh;
}

const point = (n: number) => key(scalar(n)).getPublicKey(undefined, "compressed");
const header = (kind: number) => Buffer.concat([Buffer.from("rime"), Buffer.from([kind, 1])]);
const sha = (value: Buffer | string) => createHash("sha256").update(value).digest();
function tagged(tag: string, ...fields: (Buffer | string)[]) {
  const domain = sha(tag);
  const h = createHash("sha256").update(domain).update(domain);
  for (const field of fields) {
    const bytes = Buffer.from(field);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    h.update(length).update(bytes);
  }
  return h.digest();
}

function reshare(
  purpose: "user" | "signer",
  account: Buffer,
  recipient: Buffer,
  enrollment: Buffer,
  groupSecret: number,
) {
  const groupPoint = point(groupSecret);
  if (groupPoint[0] !== 2) throw new Error("test group requires an even point");
  const group = groupPoint.subarray(1);
  const device = groupSecret + 2;
  const server = groupSecret + 4;
  const delta = 9;
  const epsilon = 13;
  const known = tagged("rime/reshare/v2/known-shares", point(device));
  const pair = (d: number, s: number) =>
    tagged("rime/pair-id/v1", purpose, group, point(d), point(s));
  const sourcePair = pair(device, server);
  const ctx = [account, group, sourcePair, enrollment, recipient, known];
  const digest = tagged("rime/reshare/v2/context", account, purpose, ...ctx.slice(1));
  const fromSource = Buffer.concat([
    header(5),
    account,
    Buffer.from([purpose === "user" ? 1 : 2]),
    ...ctx.slice(1),
    scalar(device + delta),
    point(delta),
    point(device),
    point(server),
    digest,
    tagged("rime/reshare/v2/epsilon", digest, scalar(epsilon)),
    u16(1),
    point(device),
  ]);
  const newServer = server + 2 * (delta + epsilon);
  return {
    fromSource,
    fromServer: Buffer.concat([header(7), digest, scalar(epsilon), point(newServer)]),
    pairId: pair(device + delta + epsilon, newServer),
    group,
  };
}

function box(
  plaintext: Buffer,
  enrollment: Buffer,
  nonce: Buffer,
  secret: Buffer,
  sender: ReturnType<typeof key>,
  recipient: Buffer,
) {
  const senderX = sender.getPublicKey(undefined, "compressed").subarray(1);
  const shared = sender.computeSecret(Buffer.concat([Buffer.from([2]), recipient]));
  const info = Buffer.concat([Buffer.from("rime/pair/v1"), enrollment, senderX, recipient]);
  const channel = Buffer.from(hkdfSync("sha256", shared, secret, info, 32));
  // The channel key is already the NIP-44 HKDF PRK. Expand directly.
  const expand = (previous: Buffer, counter: number) =>
    createHmac("sha256", channel)
      .update(previous)
      .update(nonce)
      .update(Buffer.from([counter]))
      .digest();
  const first = expand(Buffer.alloc(0), 1);
  const second = expand(first, 2);
  const bytes = Buffer.concat([first, second, expand(second, 3)]);
  const chunk = Math.max(32, 2 ** Math.ceil(Math.log2(plaintext.length)) / 8);
  const padded = Buffer.alloc(2 + Math.ceil(plaintext.length / chunk) * chunk);
  padded.writeUInt16BE(plaintext.length);
  plaintext.copy(padded, 2);
  const iv = Buffer.concat([Buffer.alloc(4), bytes.subarray(32, 44)]);
  const cipher = createCipheriv("chacha20", bytes.subarray(0, 32), iv);
  const encrypted = Buffer.concat([cipher.update(padded), cipher.final()]);
  const mac = createHmac("sha256", bytes.subarray(44, 76)).update(nonce).update(encrypted).digest();
  return Buffer.concat([header(16), nonce, encrypted, mac]);
}

export function pairingBFixture() {
  const sas = sasFixtures().fixture.vectors[0];
  if (!sas) throw new Error("missing SAS fixture");
  const sender = key(Buffer.from(sas.device1, "hex"));
  const recipient = key(Buffer.from(sas.device2, "hex"))
    .getPublicKey(undefined, "compressed")
    .subarray(1);
  const senderX = sender.getPublicKey(undefined, "compressed").subarray(1);
  const secret = Buffer.from(sas.p, "hex");
  const account = Buffer.from(sas.account, "hex");
  const userEnrollment = Buffer.alloc(32, 0xa3);
  const signerEnrollment = Buffer.alloc(32, 0xb2);
  const user = reshare("user", account, recipient, userEnrollment, 3);
  const signer = reshare("signer", account, recipient, signerEnrollment, 5);
  const anchor = Buffer.concat([header(68), account, Buffer.alloc(48), u16(1), senderX, u16(0)]);
  const body = (source: Buffer) => Buffer.concat([u16(source.length), source, anchor]);
  const userPlaintext = Buffer.concat([header(17), body(user.fromSource)]);
  const signerPlaintext = Buffer.concat([header(17), body(signer.fromSource)]);
  const signerOnlyPlaintext = Buffer.concat([header(18), user.pairId, body(signer.fromSource)]);
  const userNonce = Buffer.alloc(32, 0x17);
  const signerNonce = Buffer.alloc(32, 0x18);
  const signerOnlyNonce = Buffer.alloc(32, 0x19);
  const seal = (plaintext: Buffer, enrollment: Buffer, nonce: Buffer) =>
    box(plaintext, enrollment, nonce, secret, sender, recipient);
  const bytes = {
    anchor,
    userEnrollment,
    userGroup: user.group,
    retainedA: user.pairId,
    userFromSource: user.fromSource,
    userFromServer: user.fromServer,
    userNonce,
    userBox: seal(userPlaintext, userEnrollment, userNonce),
    signerEnrollment,
    signerGroup: signer.group,
    resultB: signer.pairId,
    signerFromSource: signer.fromSource,
    signerFromServer: signer.fromServer,
    signerNonce,
    signerBox: seal(signerPlaintext, signerEnrollment, signerNonce),
    signerOnlyNonce,
    signerOnlyPlaintext,
    signerOnlyBox: seal(signerOnlyPlaintext, signerEnrollment, signerOnlyNonce),
  };
  return Object.fromEntries(
    Object.entries(bytes).map(([name, value]) => [name, value.toString("hex")]),
  );
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(`${JSON.stringify(pairingBFixture(), null, 2)}\n`);
}

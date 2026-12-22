/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return, typescript/no-misused-promises -- Standalone Chromium fixture. */
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join } from "node:path";

const host = "127.0.0.1";

/** RFC 8291 / 8188: what the browser's push service does before it wakes the service worker. */
function decrypt(body, ecdh, auth) {
  const salt = body.subarray(0, 16);
  const sender = body.subarray(21, 21 + body[20]);
  const sealed = body.subarray(21 + body[20]);
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), ecdh.getPublicKey(), sender]);
  const ikm = Buffer.from(hkdfSync("sha256", ecdh.computeSecret(sender), auth, info, 32));
  const derive = (label, size) =>
    Buffer.from(hkdfSync("sha256", ikm, salt, `Content-Encoding: ${label}\0`, size));
  const open = createDecipheriv("aes-128-gcm", derive("aes128gcm", 16), derive("nonce", 12));
  open.setAuthTag(sealed.subarray(-16));
  const padded = Buffer.concat([open.update(sealed.subarray(0, -16)), open.final()]);
  return JSON.parse(padded.subarray(0, padded.lastIndexOf(2)).toString("utf8"));
}

/** A push service for the real server: it takes every push the server sends and hands it to the subscribed device. */
export async function pushReceiver() {
  const tls = process.env["RIME_C3_TLS"];
  const [cert, key] = await Promise.all([
    readFile(join(tls, "cert.pem")),
    readFile(join(tls, "key.pem")),
  ]);
  const mailboxes = new Map();
  const server = createServer({ cert, key }, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const mailbox = mailboxes.get(request.url);
    response.writeHead(mailbox === undefined ? 404 : 201).end();
    if (mailbox === undefined) return;
    const message = decrypt(Buffer.concat(chunks), mailbox.ecdh, mailbox.auth);
    mailbox.received.push({ ...message, at: Date.now() });
    await mailbox.deliver?.(message);
  });
  server.listen(0, host);
  await once(server, "listening");
  return {
    subscribe() {
      const ecdh = createECDH("prime256v1");
      const p256dh = ecdh.generateKeys("base64url");
      const auth = randomBytes(16);
      const path = `/${randomBytes(16).toString("hex")}`;
      const mailbox = { ecdh, auth, received: [], deliver: undefined };
      mailboxes.set(path, mailbox);
      return {
        mailbox,
        address: {
          endpoint: `https://${host}:${server.address().port}${path}`,
          keys: { p256dh, auth: auth.toString("base64url") },
        },
      };
    },
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
}

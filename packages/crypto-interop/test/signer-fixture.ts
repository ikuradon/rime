// oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function -- process, TLS and Web Push fixtures share a lifecycle
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, createDecipheriv, createECDH, hkdfSync } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as httpsServer } from "node:https";
import { connect as tcpConnect, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createServer as tlsServer } from "node:tls";
import { fileURLToPath } from "node:url";

import type { DeviceServer } from "../../../apps/web/src/lib/account/integration-support.ts";
import type { DeviceKey, AccountWasm } from "../../../apps/web/src/lib/account/wasm.ts";
import { ApiClient } from "../../../apps/web/src/lib/api/index.ts";
import { wasmForSync } from "../../../apps/web/src/lib/sync/signed-record-support.ts";
import type { SignerWasm } from "../../../apps/web/src/lib/signer/index.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const pkg = new URL("../../../crates/rime-wasm/pkg/", import.meta.url);
const binaryDir = resolve(root, process.env["CARGO_TARGET_DIR"] ?? "target", "debug");
const serverBinary = join(binaryDir, "rime-server");
const clientBinary = join(binaryDir, "rime-e2e");
const publicOrigin = "https://rime.example";
const localhost = "127.0.0.1";
const secureOrigin = (port: number) => `wss://${localhost}:${port}/relay`;

export const e2eEnabled = process.env["RIME_REQUIRE_E2E"] === "1";
if (
  e2eEnabled &&
  ![serverBinary, clientBinary, new URL("rime_wasm.js", pkg)].every((path) => existsSync(path))
) {
  throw new Error("Build rime-server, rime-e2e and rime-wasm before running C2");
}

type ReceivePush = (message: unknown) => void | Promise<void>;

async function listen(server: Server): Promise<number> {
  server.listen(0, localhost);
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Missing fixture listener");
  return address.port;
}

function forwardTls(key: Buffer, cert: Buffer, port: () => number) {
  const connections = new Set<Socket>();
  let subscriptions = 0;
  const server = tlsServer({ key, cert }, (downstream) => {
    const upstream = tcpConnect(port(), localhost);
    // The fixture's relay sends unmasked text frames. Its first EOSE is the
    // readiness barrier for the client waiting for an outbound connect.
    const eose = Buffer.from('["EOSE",');
    let tail = Buffer.alloc(0);
    function inspect(chunk: Buffer) {
      const bytes = Buffer.concat([tail, chunk]);
      if (bytes.includes(eose)) {
        subscriptions += 1;
        upstream.off("data", inspect);
      } else {
        tail = bytes.subarray(-(eose.length - 1));
      }
    }
    upstream.on("data", inspect);
    downstream.pipe(upstream).pipe(downstream);
    downstream.on("error", () => {
      upstream.destroy();
    });
    upstream.on("error", () => {
      downstream.destroy();
    });
    downstream.once("close", () => {
      upstream.destroy();
    });
    upstream.once("close", () => {
      downstream.destroy();
    });
  });
  server.on("connection", (socket) => {
    connections.add(socket);
    socket.once("close", () => {
      connections.delete(socket);
    });
  });
  return {
    server,
    subscriptions: () => subscriptions,
    destroy() {
      for (const socket of connections) socket.destroy();
      server.close();
    },
  };
}

async function certs(directory: string) {
  const openssl = (...args: string[]) =>
    execFileSync("openssl", args, { cwd: directory, stdio: "ignore" });
  openssl(
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "2",
    "-subj",
    "/CN=Rime C2 CA",
    "-keyout",
    "ca.key",
    "-out",
    "ca.pem",
  );
  openssl(
    "req",
    "-new",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    "/CN=localhost",
    "-keyout",
    "tls.key",
    "-out",
    "tls.csr",
  );
  await writeFile(
    join(directory, "extensions"),
    "subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=CA:FALSE\n",
  );
  openssl(
    "x509",
    "-req",
    "-in",
    "tls.csr",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-out",
    "tls.pem",
    "-days",
    "2",
    "-extfile",
    "extensions",
  );
  openssl("x509", "-in", "ca.pem", "-outform", "DER", "-out", "ca.der");
  const [key, cert, ca] = await Promise.all(
    ["tls.key", "tls.pem", "ca.pem"].map((name) => readFile(join(directory, name))),
  );
  if (!key || !cert || !ca) throw new Error("Missing fixture certificate");
  return { key, cert, ca: ca.toString() };
}

function launch(children: Set<ChildProcess>, env: NodeJS.ProcessEnv): Promise<number> {
  const process = spawn(serverBinary, { env, stdio: ["ignore", "pipe", "inherit"] });
  children.add(process);
  return new Promise((done, fail) => {
    process.once("error", fail);
    process.once("exit", (code) => {
      fail(new Error(`Server exited: ${code}`));
    });
    const lines = createInterface({ input: process.stdout });
    lines.on("line", (line) => {
      const match = /addr=127\.0\.0\.1:(\d+)/u.exec(line);
      if (match?.[1] !== undefined) done(Number(match[1]));
    });
  });
}

function receiver(receive: ReceivePush) {
  const ecdh = createECDH("prime256v1");
  const publicKey = ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    receive,
    keys: { p256dh: publicKey.toString("base64url"), auth: auth.toString("base64url") },
    decode(body: Buffer): unknown {
      if (body.length < 103 || body.readUInt32BE(16) !== 4096 || body[20] !== 65) {
        throw new Error("Invalid RFC 8291 header");
      }
      const sender = body.subarray(21, 86);
      const info = Buffer.concat([Buffer.from("WebPush: info\0"), publicKey, sender]);
      const ikm = hkdfSync("sha256", ecdh.computeSecret(sender), auth, info, 32);
      const salt = body.subarray(0, 16);
      const key = Buffer.from(hkdfSync("sha256", ikm, salt, "Content-Encoding: aes128gcm\0", 16));
      const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, "Content-Encoding: nonce\0", 12));
      const decipher = createDecipheriv("aes-128-gcm", key, nonce);
      decipher.setAuthTag(body.subarray(-16));
      const plain = Buffer.concat([decipher.update(body.subarray(86, -16)), decipher.final()]);
      if (plain.at(-1) !== 2) throw new Error("Invalid Web Push delimiter");
      const payload: unknown = JSON.parse(plain.subarray(0, -1).toString());
      return payload;
    },
  };
}

async function mockPush(key: Buffer, cert: Buffer) {
  const receivers = new Map<string, ReturnType<typeof receiver>>();
  const errors: unknown[] = [];
  const tasks = new Set<Promise<void>>();
  const server = httpsServer({ key, cert }, (request, response) => {
    const target = receivers.get(request.url ?? "");
    if (
      request.method !== "POST" ||
      !target ||
      request.headers["content-encoding"] !== "aes128gcm"
    ) {
      response.writeHead(400).end();
      errors.push(new Error("Invalid mock push request"));
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on("end", () => {
      try {
        const message = target.decode(Buffer.concat(chunks));
        response.writeHead(201).end();
        const task = Promise.resolve()
          .then(() => target.receive(message))
          .catch((error: unknown) => {
            errors.push(error);
          });
        tasks.add(task);
        void task.finally(() => {
          tasks.delete(task);
        });
      } catch (error) {
        errors.push(error);
        response.writeHead(400).end();
      }
    });
  });
  const port = await listen(server);
  return {
    errors,
    async subscribe(api: ApiClient, receive: ReceivePush): Promise<void> {
      const path = `/${randomBytes(16).toString("hex")}`;
      const target = receiver(receive);
      receivers.set(path, target);
      await api.request("PUT", "/v1/devices/self/push", {
        subscription: { endpoint: `https://${localhost}:${port}${path}`, keys: target.keys },
      });
    },
    async close(): Promise<void> {
      server.closeAllConnections();
      server.close();
      await Promise.all(tasks);
    },
  };
}

export async function launchSignerFixture(loopbackRelayCa = true) {
  const wasm = await signerWasm();
  const directory = await mkdtemp(join(tmpdir(), "rime-c2-"));
  const children = new Set<ChildProcess>();
  const stops: (() => void | Promise<void>)[] = [];
  async function close(): Promise<void> {
    const exits = [...children].map((child) => {
      if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
      const exit = once(child, "exit");
      child.kill("SIGKILL");
      return exit;
    });
    await Promise.all(exits);
    await Promise.all(stops.map((stop) => Promise.resolve(stop())));
    await rm(directory, { recursive: true, force: true });
  }

  try {
    const { key, cert, ca } = await certs(directory);
    const caFile = join(directory, "ca.pem");
    const caDer = join(directory, "ca.der");
    const externalPort = await launch(children, { RIME_ADDR: `${localhost}:0`, NO_COLOR: "1" });
    const externalTls = forwardTls(key, cert, () => externalPort);
    stops.push(() => {
      externalTls.destroy();
    });
    const external = secureOrigin(await listen(externalTls.server));
    let apiPort = 0;
    const builtinTls = forwardTls(key, cert, () => apiPort);
    stops.push(() => {
      builtinTls.destroy();
    });
    const builtin = secureOrigin(await listen(builtinTls.server));
    const push = await mockPush(key, cert);
    stops.push(() => push.close());
    const masterKey = join(directory, "master.key");
    await writeFile(masterKey, randomBytes(32), { mode: 0o600 });
    const env = {
      RIME_ADDR: `${localhost}:0`,
      RIME_DATA_DIR: join(directory, "data"),
      RIME_MASTER_KEY_FILE: masterKey,
      RIME_PUBLIC_ORIGIN: publicOrigin,
      RIME_RELAY_URL: builtin,
      RIME_VAPID_PRIVATE_KEY_FILE: join(directory, "vapid.key"),
      RIME_PUSH_DEV_LOOPBACK_CA_FILE: caDer,
      ...(loopbackRelayCa
        ? { RIME_RELAY_DEV_LOOPBACK_CA_FILE: caDer }
        : {
            RIME_RELAY_ALLOW: new URL(external).host,
          }),
      REGISTRATION: "invite",
      NO_COLOR: "1",
    };
    const vapid = execFileSync(serverBinary, ["vapid", "generate"], {
      env,
      encoding: "utf8",
    }).trim();
    const fullEnv = { ...env, RIME_VAPID_PUBLIC_KEY: vapid };
    const invites = Array.from({ length: 4 }, () =>
      execFileSync(serverBinary, ["invite", "create"], { env: fullEnv, encoding: "utf8" }).trim(),
    );
    apiPort = await launch(children, fullEnv);
    const address = `http://${localhost}:${apiPort}`;
    const server: DeviceServer = {
      wasm,
      publicOrigin,
      signed: (device?: DeviceKey, transport?: typeof fetch) =>
        new ApiClient(publicOrigin, device, transport, address),
      forward: (input, options) =>
        fetch(
          address +
            new URL(
              typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
            ).pathname,
          options,
        ),
      invite(index) {
        const invite = invites[index];
        if (invite === undefined) throw new Error("Missing C2 invite");
        return invite;
      },
      saveKit: (_name, bytes) => Promise.resolve(bytes.slice()),
      close,
    };
    return {
      server,
      wasm,
      push,
      builtin,
      external,
      ca,
      caFile,
      subscriptions: externalTls.subscriptions,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function signerWasm(): Promise<AccountWasm & SignerWasm> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- generated browser WASM package
  const wasm = (await import(new URL("rime_wasm.js", pkg).href)) as AccountWasm & SignerWasm;
  const sync = await wasmForSync();
  sync.initSync({ module: await readFile(new URL("rime_wasm_bg.wasm", pkg)) });
  return wasm;
}

export function rustClient(
  caseName: string,
  input: string,
  user: string,
  ca: string,
  ...extra: string[]
) {
  const child = spawn(clientBinary, [caseName, input, user, ...extra], {
    env: { ...process.env, SSL_CERT_FILE: ca },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines = createInterface({ input: child.stdout });
  let errors = "";
  child.stderr.on("data", (chunk: Buffer) => {
    errors += chunk.toString();
  });
  const done = once(child, "close").then(([code]) => {
    if (code !== 0) throw new Error(`rust-nostr ${caseName} failed: ${errors}`);
    return true;
  });
  const firstLine = Promise.withResolvers<string>();
  lines.once("line", firstLine.resolve);
  return { child, firstLine: firstLine.promise, done };
}

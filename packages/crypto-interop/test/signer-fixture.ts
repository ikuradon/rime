// oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function -- process, TLS and Web Push fixtures share a lifecycle
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, createDecipheriv, createECDH, createHash, hkdfSync } from "node:crypto";
import { once } from "node:events";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as httpsServer } from "node:https";
import { connect as tcpConnect, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { createServer as tlsServer } from "node:tls";
import { fileURLToPath } from "node:url";

import { launchDeviceServer } from "../../../apps/web/src/lib/account/integration-support.ts";
import type { AccountWasm } from "../../../apps/web/src/lib/account/wasm.ts";
import { ApiClient } from "../../../apps/web/src/lib/api/index.ts";
import { wasmForSync } from "../../../apps/web/src/lib/sync/signed-record-support.ts";
import type { SignerWasm } from "../../../apps/web/src/lib/signer/index.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const pkg = new URL("../../../crates/rime-wasm/pkg/", import.meta.url);
const binaryDir = resolve(root, process.env["CARGO_TARGET_DIR"] ?? "target", "debug");
const serverBinary = join(binaryDir, "rime-server");
const clientBinary = join(binaryDir, "rime-e2e");
const localhost = "127.0.0.1";
const secureOrigin = (port: number) => `wss://${localhost}:${port}/relay`;

export const e2eEnabled = process.env["RIME_REQUIRE_E2E"] === "1";
if (
  e2eEnabled &&
  ![serverBinary, clientBinary, new URL("rime_wasm.js", pkg)].every((path) => existsSync(path))
) {
  throw new Error("Build rime-server, rime-e2e and rime-wasm before running C2");
}

/** The job that the server makes of the request `event` for `account`. */
export function jobOf(account: string, event: string): string {
  return createHash("sha256").update(account, "hex").update(event, "hex").digest("hex");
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
  // While `holding`, a relay's EOSE (and what follows it on that connection) waits for `release`.
  let holding = false;
  const held = new Set<() => void>();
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
    let gate: Buffer[] | undefined;
    const flush = () => {
      for (const chunk of gate ?? []) downstream.write(chunk);
      gate = undefined;
    };
    upstream.on("data", (chunk: Buffer) => {
      if (gate !== undefined) gate.push(chunk);
      else if (holding && chunk.includes(eose)) {
        gate = [chunk];
        held.add(flush);
      } else downstream.write(chunk);
    });
    downstream.pipe(upstream);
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
    connections: () => connections.size,
    /** Hold every EOSE the relay sends from now on until `release()`; `held()` counts them. */
    holdEose() {
      holding = true;
      return {
        held: () => held.size,
        release() {
          holding = false;
          for (const flush of held) flush();
          held.clear();
        },
      };
    },
    /** Cut every live connection through this relay, keeping the listener (a transient outage). */
    drop() {
      for (const socket of connections) socket.destroy();
    },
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

/** Builds the library that makes the storage of the server slow or full. */
function faultyStorage(directory: string) {
  const library = join(directory, "faulty-storage.so");
  const source = fileURLToPath(new URL("faulty-storage.c", import.meta.url));
  execFileSync("cc", ["-shared", "-fPIC", "-O2", "-o", library, source, "-ldl"]);
  const setting = join(directory, "storage-fault");
  const state = { slow: 0, full: 0, after: "" };
  return {
    env: { LD_PRELOAD: library, STORAGE_FAULT_FILE: setting },
    set(change: Partial<typeof state>) {
      Object.assign(state, change);
      // The server reads this at any moment, so it is replaced in one step.
      writeFileSync(`${setting}.next`, `${state.slow} ${state.full} ${state.after}`);
      renameSync(`${setting}.next`, setting);
    },
  };
}

async function mockPush(key: Buffer, cert: Buffer) {
  const receivers = new Map<string, ReturnType<typeof receiver>>();
  const errors: unknown[] = [];
  const tasks = new Map<Promise<void>, ReturnType<typeof receiver>>();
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
        tasks.set(task, target);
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
    async subscribe(api: ApiClient, receive: ReceivePush): Promise<() => Promise<void>> {
      const path = `/${randomBytes(16).toString("hex")}`;
      let connected = true;
      const target = receiver((message) => {
        if (connected) return receive(message);
      });
      receivers.set(path, target);
      await api.request("PUT", "/v1/devices/self/push", {
        subscription: { endpoint: `https://${localhost}:${port}${path}`, keys: target.keys },
      });
      // The push service can still accept queued deliveries while the device is offline.
      return async () => {
        connected = false;
        await Promise.all(
          [...tasks].filter(([, recipient]) => recipient === target).map(([task]) => task),
        );
      };
    },
    async close(): Promise<void> {
      server.closeAllConnections();
      server.close();
      await Promise.all(tasks.keys());
    },
  };
}

/**
 * The server's job protocol is always explicit (I6 §6.1): the legacy C2 suite passes `legacy` with API 1
 * and the shared suite passes `shared` with API 2. `server.signed` builds a client of the same API.
 * With `faulty` (Linux only), `slowSync` sets how long the server waits after every sync of its databases, and
 * `fullDisk` makes writes fail outside `local.db`.
 * `manyApps` is for suites whose cases connect one new app after the other to the same signer. The limit for apps
 * that are not connected yet (`strangers-e2e`) is out of their way.
 */
export async function launchSignerFixture(
  loopbackRelayCa: boolean,
  protocol?: "legacy" | "shared",
  faulty = false,
  {
    manyApps = false,
    ...environment
  }: { RIME_JSON_LOGS?: "1"; RUST_LOG?: "debug"; manyApps?: boolean } = {},
) {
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
    const externalRelay = async () => {
      const port = await launch(children, { RIME_ADDR: `${localhost}:0`, NO_COLOR: "1" });
      const tls = forwardTls(key, cert, () => port);
      stops.push(() => {
        tls.destroy();
      });
      return {
        url: secureOrigin(await listen(tls.server)),
        subscriptions: tls.subscriptions,
        connections: tls.connections,
        drop: () => {
          tls.drop();
        },
        holdEose: () => tls.holdEose(),
      };
    };
    const external = await externalRelay();
    // Give the outbound cases a route with no watches owned by earlier cases.
    const outbound = await externalRelay();
    const switched = await externalRelay();
    let apiPort = 0;
    const builtinTls = forwardTls(key, cert, () => apiPort);
    stops.push(() => {
      builtinTls.destroy();
    });
    const builtin = secureOrigin(await listen(builtinTls.server));
    const push = await mockPush(key, cert);
    stops.push(() => push.close());
    const relayConfig = join(directory, "relay.json");
    if (manyApps)
      await writeFile(
        relayConfig,
        JSON.stringify({ relay: { signer_requests_unconnected_at_once: 1000 } }),
      );
    const storage = faulty ? faultyStorage(directory) : undefined;
    // One invite for each account. The shared C2 cases spread their use of the keys over several.
    const server = await launchDeviceServer(12, undefined, {
      ...storage?.env,
      ...environment,
      ...(manyApps ? { RIME_RELAY_CONFIG: relayConfig } : {}),
      RIME_RELAY_URL: builtin,
      RIME_JOB_PROTOCOL: protocol,
      RIME_PUSH_DEV_LOOPBACK_CA_FILE: caDer,
      ...(loopbackRelayCa
        ? { RIME_RELAY_DEV_LOOPBACK_CA_FILE: caDer }
        : { RIME_RELAY_ALLOW: new URL(external.url).host }),
    });
    stops.push(() => server.close());
    apiPort = Number(new URL(server.address).port);
    const api = protocol === "legacy" ? 1 : 2;
    return {
      protocol,
      api,
      server: {
        ...server,
        close,
        signed: (device?: Parameters<typeof server.signed>[0], transport?: typeof fetch) =>
          new ApiClient(server.publicOrigin, api, device, transport, server.address),
      },
      wasm,
      push,
      builtin,
      /** The address of the relay in a bunker URI of this device's signer: a new app may ring by it for 20 minutes. */
      async invitation(device: ApiClient): Promise<string> {
        const reply = await device.request<{ ticket: string }>("POST", "/v1/connect-tickets");
        return `${builtin}?t=${reply.ticket}`;
      },
      external: external.url,
      externalRelay: external,
      outbound,
      switched: switched.url,
      switchedRelay: switched,
      ca,
      caFile,
      slowSync(ms: number) {
        if (storage === undefined) throw new Error("Launch the fixture with faulty storage");
        storage.set({ slow: ms });
      },
      /** With `after`, the disk is full only once this word was written to the log of `local.db`. */
      fullDisk(full: boolean, after = "") {
        if (storage === undefined) throw new Error("Launch the fixture with faulty storage");
        storage.set({ full: full ? 1 : 0, after });
      },
      /** Not even `local.db` can be written. */
      fullDiskForAll() {
        if (storage === undefined) throw new Error("Launch the fixture with faulty storage");
        storage.set({ full: 2, after: "" });
      },
      /** `local.db` cannot be written once `main.db` has stored the response with this content. */
      fullDiskAfterResponse(content: string) {
        if (storage === undefined) throw new Error("Launch the fixture with faulty storage");
        storage.set({ full: 3, after: content.slice(0, 31) });
      },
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
  return rustSession(caseName, [input, user, ...extra], ca);
}

/**
 * The rust-nostr client. `clientKey` (hex) keeps one C across processes; stdout lines are kept in
 * order for `next()` and for the report's client log.
 */
export function rustSession(caseName: string, args: string[], ca: string, clientKey?: string) {
  const child = spawn(clientBinary, [caseName, ...args], {
    env: {
      ...process.env,
      SSL_CERT_FILE: ca,
      ...(clientKey === undefined ? {} : { RIME_E2E_CLIENT_KEY: clientKey }),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = createInterface({ input: child.stdout });
  const output: string[] = [];
  const waiting: ((line: string) => void)[] = [];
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
  let read = 0;
  lines.on("line", (line) => {
    output.push(line);
    waiting.shift()?.(line);
  });
  return {
    child,
    firstLine: firstLine.promise,
    done,
    output,
    /** The next unread stdout line. */
    next(): Promise<string> {
      const index = read;
      read += 1;
      const line = output[index];
      if (line !== undefined) return Promise.resolve(line);
      const next = Promise.withResolvers<string>();
      waiting.push((received) => {
        next.resolve(received);
      });
      void done.catch(next.reject);
      return next.promise;
    },
    send(line: string): void {
      child.stdin.write(`${line}\n`);
    },
  };
}

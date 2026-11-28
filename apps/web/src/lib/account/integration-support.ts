// oxlint-disable import/max-dependencies -- the shared test server and its helpers
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, promises } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { ApiClient, opId } from "../api/index.ts";
import type { DbSource } from "../storage/index.ts";
import { testWriter } from "../storage/test-support.ts";
import { InitialEnrollment, type AccountWasm, type DeviceKey } from "./index.ts";

const root = fileURLToPath(new URL("../../../../../", import.meta.url));
const pkg = new URL("../../../../../crates/rime-wasm/pkg/", import.meta.url);
const binary = resolve(root, process.env["CARGO_TARGET_DIR"] ?? "target", "debug/rime-server");
const publicOrigin = "https://rime.example";
const { mkdtemp, readFile, rm, writeFile } = promises;

export const available = existsSync(new URL("rime_wasm.js", pkg)) && existsSync(binary);
if (!available && process.env["RIME_REQUIRE_WASM"] === "1") {
  throw new Error("Build rime-server and rime-wasm before running the device integration tests");
}

export function requestUrl(input: string | URL | Request): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function listening(server: ChildProcess): Promise<string> {
  return new Promise((done, fail) => {
    let output = "";
    server.on("error", () => {
      fail(new Error("Couldn't start integration server"));
    });
    server.on("exit", () => {
      fail(new Error("Integration server exited before binding"));
    });
    server.stdout?.on("data", (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-4096);
      const match = /addr=(127\.0\.0\.1:\d+)/u.exec(output);
      if (match?.[1] !== undefined) done(`http://${match[1]}`);
    });
  });
}

async function stop(server: ChildProcess): Promise<void> {
  if (server.exitCode !== null || server.signalCode !== null) return;
  await new Promise<void>((done) => {
    server.once("exit", () => {
      done();
    });
    server.kill("SIGINT");
  });
}

function invite(env: NodeJS.ProcessEnv): string {
  try {
    return execFileSync(binary, ["invite", "create"], { env, encoding: "utf8" }).trim();
  } catch {
    throw new Error("The integration server could not create a test invite");
  }
}

function seedBrowsers(directory: string, account: string, keys: string[]): void {
  using db = new DatabaseSync(join(directory, "data", "main.db"), { timeout: 5000 });
  const insert = db.prepare(
    `INSERT INTO devices (device_key, account_id, name, created_at, initial_creator, state)
     VALUES (?, ?, 'Pre-existing browser', unixepoch(), 0, 'active')`,
  );
  db.exec("BEGIN");
  for (const key of keys) insert.run(Buffer.from(key, "hex"), Buffer.from(account, "hex"));
  db.exec("COMMIT");
}

// The real server listener receives the same bytes through this test proxy.
function fixture(
  wasm: AccountWasm,
  directory: string,
  address: string,
  server: ChildProcess,
  invites: string[],
) {
  return {
    wasm,
    publicOrigin,
    address,
    signed: (key?: DeviceKey, fetcher?: typeof fetch) =>
      new ApiClient(publicOrigin, key, fetcher, address),
    forward: ((input, options) =>
      fetch(address + new URL(requestUrl(input)).pathname, options)) satisfies typeof fetch,
    seedBrowsers(account: string, keys: string[]): void {
      seedBrowsers(directory, account, keys);
    },
    invite(index: number): string {
      const code = invites[index];
      if (code === undefined) throw new Error("No such fixture invite");
      return code;
    },
    async saveKit(name: string, bytes: Uint8Array): Promise<Uint8Array> {
      const file = join(directory, name);
      await writeFile(file, bytes, { mode: 0o600 });
      return readFile(file);
    },
    expireRecoveryEnrollment(id: string, at: number): void {
      using db = new DatabaseSync(join(directory, "data", "main.db"), { timeout: 5000 });
      const result = db
        .prepare("UPDATE enrollments SET expires_at = ? WHERE id = ?")
        .run(at, Buffer.from(id, "hex"));
      if (result.changes !== 1) throw new Error("No such enrollment");
    },
    expireKit(key: string, at: number): void {
      using db = new DatabaseSync(join(directory, "data", "main.db"), { timeout: 5000 });
      const result = db
        .prepare(
          "UPDATE devices SET revocation_at = ? WHERE device_key = ? AND state = 'revocation_pending'",
        )
        .run(at, Buffer.from(key, "hex"));
      if (result.changes !== 1) throw new Error("No such pending kit");
    },
    async close(): Promise<void> {
      await stop(server);
      await rm(directory, { recursive: true, force: true });
    },
  };
}

// oxlint-disable-next-line eslint/max-lines-per-function -- fixture owns the whole process lifetime
export async function launchDeviceServer(
  inviteCount = 2,
  kitOrigin?: string,
  relay: Partial<
    Record<
      | "RIME_RELAY_URL"
      | "RIME_RELAY_DEV_LOOPBACK_CA_FILE"
      | "RIME_RELAY_ALLOW"
      | "RIME_JOB_PROTOCOL"
      | "RIME_PUSH_DEV_LOOPBACK_CA_FILE",
      string
    >
  > = {},
): Promise<ReturnType<typeof fixture>> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- generated wasm package
  const wasm = (await import(new URL("rime_wasm.js", pkg).href)) as AccountWasm & {
    initSync(input: { module: Uint8Array }): unknown;
  };
  wasm.initSync({ module: await readFile(new URL("rime_wasm_bg.wasm", pkg)) });
  const directory = await mkdtemp(join(tmpdir(), "rime-device-"));
  let server: ChildProcess | undefined;
  try {
    const keyFile = join(directory, "master.key");
    await writeFile(keyFile, randomBytes(32), { mode: 0o600 });
    const env = {
      RIME_MASTER_KEY_FILE: keyFile,
      RIME_DATA_DIR: join(directory, "data"),
      RIME_ADDR: "127.0.0.1:0",
      RIME_PUBLIC_ORIGIN: publicOrigin,
      ...(kitOrigin === undefined ? {} : { RIME_KIT_ORIGIN: kitOrigin }),
      RIME_RELAY_URL: "wss://rime.example/relay",
      ...relay,
      RIME_VAPID_PRIVATE_KEY_FILE: join(directory, "vapid.key"),
      REGISTRATION: "invite",
      RUST_LOG: "info",
      NO_COLOR: "1",
    };
    const vapidPublicKey = execFileSync(binary, ["vapid", "generate"], {
      env,
      encoding: "utf8",
    }).trim();
    const serverEnv = { ...env, RIME_VAPID_PUBLIC_KEY: vapidPublicKey };
    const invites = Array.from({ length: inviteCount }, () => invite(serverEnv));
    server = spawn(binary, { env: serverEnv, stdio: ["ignore", "pipe", "ignore"] });
    return fixture(wasm, directory, await listening(server), server, invites);
  } catch (error) {
    if (server) await stop(server);
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export type DeviceServer = Awaited<ReturnType<typeof launchDeviceServer>>;

interface ObservedPost {
  url: string;
  body: { step: string; op_id?: unknown };
  bytes: Uint8Array;
  send(this: void): Promise<Response>;
}

export function observePost(
  step: string,
  action: (post: ObservedPost) => Promise<Response>,
  transport: typeof fetch = fetch,
): typeof fetch {
  return (input, options) => {
    const bytes = options?.body;
    if (!(bytes instanceof Uint8Array)) return transport(input, options);
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (body === null || typeof body !== "object" || !("step" in body) || body.step !== step)
      return transport(input, options);
    return action({
      body: { step, ...("op_id" in body && { op_id: body.op_id }) },
      bytes,
      url: requestUrl(input),
      send: () => transport(input, options),
    });
  };
}

export function replyError(code: "check_failed" | "conflict", status: number): Response {
  return Response.json({ error: { code } }, { status });
}

export async function initial(
  server: ReturnType<typeof fixture>,
  key: DeviceKey,
  storage: DbSource,
  id: string,
  nsec?: string,
) {
  const { wasm, signed } = server;
  const api = signed(key);
  const user = new InitialEnrollment(
    wasm,
    testWriter(storage),
    api,
    id,
    "user",
    opId(),
    nsec === undefined ? "dkg" : "import",
  );
  const signer = new InitialEnrollment(wasm, testWriter(storage), api, id, "signer", opId());
  try {
    return { user: await user.activate(nsec), signer: await signer.activate() };
  } finally {
    user.free();
    signer.free();
  }
}

export function loseFirstAccountReply(
  sent: { authorization: string | null; body: unknown }[],
): typeof fetch {
  return async (input, options) => {
    const response = await fetch(input, options);
    if (requestUrl(input).endsWith("/v1/accounts")) {
      sent.push({
        authorization: new Headers(options?.headers).get("authorization"),
        body: options?.body instanceof Uint8Array ? options.body.slice() : options?.body,
      });
      if (sent.length === 1) {
        await response.body?.cancel();
        throw new Error("response lost after commit");
      }
    }
    return response;
  };
}

export function dropReplies(
  step: string,
  sent: Uint8Array[],
  count: number,
  next: typeof fetch = fetch,
): typeof fetch {
  return observePost(
    step,
    async ({ bytes, send }) => {
      sent.push(bytes.slice());
      const reply = await send();
      if (sent.length <= count) {
        await reply.body?.cancel();
        throw new Error("reply lost after commit");
      }
      return reply;
    },
    next,
  );
}

export function expectSameBytes(sent: Uint8Array[]): boolean {
  const first = sent[0];
  return (
    first !== undefined &&
    first.length > 0 &&
    sent.every((bytes) => Buffer.compare(first, bytes) === 0)
  );
}

export function rejectOnce(
  code: "check_failed" | "conflict",
  status: number,
  applies: (post: ObservedPost) => boolean = () => true,
): (post: ObservedPost) => Promise<Response> {
  let rejected = false;
  return (post) => {
    if (rejected || !applies(post)) return post.send();
    rejected = true;
    return Promise.resolve(replyError(code, status));
  };
}

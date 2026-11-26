import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createECDH, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ApiClient, opId } from "../api/index.ts";
import type { DbSource } from "../storage/index.ts";
import { InitialEnrollment, type AccountWasm, type DeviceKey } from "./index.ts";

const root = fileURLToPath(new URL("../../../../../", import.meta.url));
const pkg = new URL("../../../../../crates/rime-wasm/pkg/", import.meta.url);
const binary = resolve(root, process.env["CARGO_TARGET_DIR"] ?? "target", "debug/rime-server");
const publicOrigin = "http://127.0.0.1";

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
    // The real server listener receives the same bytes through this test proxy.
    signed: (key?: DeviceKey, fetcher?: typeof fetch) =>
      new ApiClient(publicOrigin, key, fetcher, address),
    forward: ((input, options) =>
      fetch(address + new URL(requestUrl(input)).pathname, options)) satisfies typeof fetch,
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
    async close(): Promise<void> {
      await stop(server);
      await rm(directory, { recursive: true, force: true });
    },
  };
}

export async function launchDeviceServer(): Promise<ReturnType<typeof fixture>> {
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
      RIME_RELAY_URL: "wss://rime.example/relay",
      RIME_VAPID_PUBLIC_KEY: createECDH("prime256v1").generateKeys().toString("base64url"),
      REGISTRATION: "invite",
      RUST_LOG: "info",
      NO_COLOR: "1",
    };
    const invites = [invite(env), invite(env)];
    server = spawn(binary, { env, stdio: ["ignore", "pipe", "ignore"] });
    return fixture(wasm, directory, await listening(server), server, invites);
  } catch (error) {
    if (server) await stop(server);
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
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
    storage,
    api,
    id,
    "user",
    opId(),
    nsec === undefined ? "dkg" : "import",
  );
  const signer = new InitialEnrollment(wasm, storage, api, id, "signer", opId());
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
        body: options?.body,
      });
      if (sent.length === 1) {
        await response.body?.cancel();
        throw new Error("response lost after commit");
      }
    }
    return response;
  };
}

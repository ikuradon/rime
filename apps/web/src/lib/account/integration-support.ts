// oxlint-disable eslint/max-lines, import/max-dependencies -- Shared real-server lifecycle and registration fixtures.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, promises } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { ApiClient, opId } from "../api/index.ts";
import {
  acquireRegistration,
  completeRegistration,
  currentDevicePublicKey,
  duringRegistration,
  savePairingIdentity,
  type DbSource,
  type Writer,
} from "../storage/index.ts";
import { registrationClient } from "./writer-client.ts";
import {
  createAccount,
  InitialEnrollment,
  RecipientEnrollment,
  offerDevice,
  offerReshare,
  finishReshare,
  type AccountWasm,
  type DeviceKey,
} from "./index.ts";

const root = fileURLToPath(new URL("../../../../../", import.meta.url));
const pkg = new URL("../../../../../crates/rime-wasm/pkg/", import.meta.url);
const binary = resolve(root, process.env["CARGO_TARGET_DIR"] ?? "target", "debug/rime-server");
const publicOrigin = "https://rime.example";
const { mkdtemp, readFile, readdir, rm, writeFile } = promises;

export const available = existsSync(new URL("rime_wasm.js", pkg)) && existsSync(binary);
if (!available && process.env["RIME_REQUIRE_WASM"] === "1") {
  throw new Error("Build rime-server and rime-wasm before running the device integration tests");
}

/** A live owner, including one this user may not signal. */
function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

/**
 * A spec that times out, throws or is killed never reaches `close()`, so its directory stays. The
 * name carries the owner's process ID: remove only directories whose owner has exited, so a parallel
 * run keeps its own. Best effort; another user's directory cannot be removed and is left.
 */
async function removeAbandonedDirectories(): Promise<void> {
  const temporary = tmpdir();
  await Promise.all(
    (await readdir(temporary)).map(async (name) => {
      const owner = /^rime-device-(\d+)-/u.exec(name)?.[1];
      if (owner === undefined || running(Number(owner))) return;
      await rm(join(temporary, name), { recursive: true, force: true }).catch(() => {});
    }),
  );
}

export function requestUrl(input: string | URL | Request): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function listening(server: ChildProcess, log: Buffer[]): Promise<string> {
  return new Promise((done, fail) => {
    let output = "";
    server.on("error", () => {
      fail(new Error("Couldn't start integration server"));
    });
    server.on("exit", () => {
      fail(new Error("Integration server exited before binding"));
    });
    server.stdout?.on("data", (chunk: Buffer) => {
      log.push(chunk);
      output = (output + chunk.toString()).slice(-4096);
      const match = /addr(?:=|":")(127\.0\.0\.1:\d+)/u.exec(output);
      if (match?.[1] !== undefined) done(`http://${match[1]}`);
    });
  });
}

async function stop(server: ChildProcess, signal: "SIGINT" | "SIGTERM" = "SIGINT"): Promise<void> {
  if (server.exitCode !== null || server.signalCode !== null) return;
  await new Promise<void>((done) => {
    server.once("exit", () => {
      done();
    });
    server.kill(signal);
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

/** Spends what the device's account may use of its keys in a minute. All of it is free again at `until`. */
function spendEcdhBudget(directory: string, device: string, until: number): void {
  using db = new DatabaseSync(join(directory, "data", "main.db"), { timeout: 5000 });
  const result = db
    .prepare(
      `WITH RECURSIVE n(i) AS (VALUES (1) UNION ALL SELECT i + 1 FROM n WHERE i < 120)
       INSERT INTO job_ecdh_uses (account_id, device_key, pair_id, job_id, fence, peer, used_at)
       SELECT account_id, device_key, X'', X'', 0, X'', ?1 FROM devices, n WHERE device_key = ?2`,
    )
    .run(until - 60, Buffer.from(device, "hex"));
  if (result.changes !== 120) throw new Error("No device for fixture");
}

/** Counts the intents in `local.db` whose write to `main.db` never completed. */
function unfinishedWrites(directory: string) {
  using db = new DatabaseSync(join(directory, "data", "local.db"), { timeout: 5000 });
  db.exec(`ATTACH '${join(directory, "data", "main.db")}' AS main_db`);
  const count = (table: string, operation: string) =>
    Number(
      db
        .prepare(
          `SELECT count(*) AS n FROM main.${table}
           WHERE ${operation} NOT IN (SELECT op_uuid FROM main_db.applied_ops)`,
        )
        .get()?.["n"],
    );
  return {
    binding: count("job_binding_intents", "operation"),
    terminal: count("job_terminal_intents", "operation"),
    log: count("intent", "op_uuid"),
  };
}

/** Whether `local.db` has not confirmed the last commit of `main.db`. */
function unconfirmed(directory: string): boolean {
  using db = new DatabaseSync(join(directory, "data", "local.db"), { timeout: 5000 });
  db.exec(`ATTACH '${join(directory, "data", "main.db")}' AS main_db`);
  const row = db
    .prepare(
      `SELECT (SELECT commit_seq FROM main_db.store_state)
            > (SELECT commit_seq FROM main.ratchet) AS behind`,
    )
    .get();
  return row?.["behind"] === 1;
}

function outboundDatabase(directory: string) {
  return {
    outboundAuthorization(job: string): { head: number; id: string } | undefined {
      using db = new DatabaseSync(join(directory, "data", "main.db"), { timeout: 5000 });
      const value = db
        .prepare(
          "SELECT head_seq AS head, lower(hex(authorization_id)) AS id FROM job_authorizations WHERE job_id = ?",
        )
        .get(Buffer.from(job, "hex"));
      if (typeof value?.["head"] !== "number" || typeof value["id"] !== "string") return undefined;
      return { head: value["head"], id: value["id"] };
    },
    outboundResponseCount(job: string): number {
      using db = new DatabaseSync(join(directory, "data", "main.db"), { timeout: 5000 });
      const result = db
        .prepare(
          "SELECT count(*) AS n FROM job_responses WHERE event_id = (SELECT response_id FROM jobs WHERE id = ?)",
        )
        .get(Buffer.from(job, "hex"));
      return Number(result?.["n"]);
    },
    divergeOutboundJournal(job: string, diverged: boolean): void {
      using db = new DatabaseSync(join(directory, "data", "local.db"), { timeout: 5000 });
      const result = db
        .prepare("UPDATE job_terminal_intents SET state = ? WHERE job_id = ?")
        .run(diverged ? "test_diverged" : "completed", Buffer.from(job, "hex"));
      if (result.changes !== 1) throw new Error("No terminal intent for fixture");
    },
    expireOutboundJob(job: string, at: number): void {
      using db = new DatabaseSync(join(directory, "data", "main.db"), { timeout: 5000 });
      const result = db
        .prepare(
          "UPDATE jobs SET deadline = ?1, lease_expires_at = min(lease_expires_at, ?1) WHERE id = ?2",
        )
        .run(at, Buffer.from(job, "hex"));
      if (result.changes !== 1) throw new Error("No outbound job for fixture");
    },
  };
}

// The real server listener receives the same bytes through this test proxy.
// oxlint-disable-next-line eslint/max-lines-per-function -- one server fixture owns the matching database helpers
function fixture(
  wasm: AccountWasm,
  directory: string,
  address: string,
  start: { server: ChildProcess; again: () => Promise<ChildProcess> },
  invites: string[],
  apiProtocol: 1 | 2,
  log: Buffer[],
) {
  let { server } = start;
  return {
    wasm,
    publicOrigin,
    address,
    signed: (key?: DeviceKey, fetcher?: typeof fetch) =>
      new ApiClient(publicOrigin, apiProtocol, key, fetcher, address),
    forward: ((input, options) =>
      fetch(address + new URL(requestUrl(input)).pathname, options)) satisfies typeof fetch,
    /** Everything the server has written to its log so far. */
    log: () => Buffer.concat(log).toString(),
    /** Stops the server and starts it again with the same data and address. */
    async restart(stopped: () => void = () => {}): Promise<void> {
      await stop(server);
      stopped();
      server = await start.again();
    },
    /** Restarts the server as a service manager does. Returns the exit code and the files of the stopped server. */
    async terminate(): Promise<{ code: number | null; files: string[] }> {
      await stop(server, "SIGTERM");
      const left = { code: server.exitCode, files: await readdir(join(directory, "data")) };
      server = await start.again();
      return { ...left, files: left.files.toSorted() };
    },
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
    /** F9: 予約したキットの失効の時刻を動かす（回の間に期限が来る場合の試験）。 */
    moveKitDeadline(key: string, at: number): void {
      using db = new DatabaseSync(join(directory, "data", "main.db"), { timeout: 5000 });
      const result = db
        .prepare(
          "UPDATE devices SET revocation_at = ? WHERE device_key = ? AND state = 'revocation_pending'",
        )
        .run(at, Buffer.from(key, "hex"));
      if (result.changes !== 1) throw new Error("No pending kit revocation");
    },
    /** F9: 占有中の回の固定の期限を動かす（列と、回の照会が返す本文の両方）。 */
    moveRoundDeadline(at: number): void {
      using db = new DatabaseSync(join(directory, "data", "local.db"), { timeout: 5000 });
      const result = db
        .prepare(
          `UPDATE log_repair_rounds SET expires_at = ?1,
             round = CAST(json_set(CAST(round AS TEXT), '$.expires_at', CAST(?1 AS INTEGER)) AS BLOB)
           WHERE ended = 0`,
        )
        .run(BigInt(at));
      if (result.changes !== 1) throw new Error("No open repair round");
    },
    expireRecoveryEnrollment(id: string, at: number): void {
      using db = new DatabaseSync(join(directory, "data", "main.db"), { timeout: 5000 });
      const result = db
        .prepare("UPDATE enrollments SET expires_at = ? WHERE id = ?")
        .run(at, Buffer.from(id, "hex"));
      if (result.changes !== 1) throw new Error("No such enrollment");
    },
    expirePairing(sid: string): void {
      using db = new DatabaseSync(join(directory, "data", "local.db"), { timeout: 5000 });
      const result = db
        .prepare("UPDATE pairings SET expires_at = unixepoch() WHERE sid = ?")
        .run(Buffer.from(sid, "hex"));
      if (result.changes !== 1) throw new Error("No SAS mailbox for this fixture");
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
    ...outboundDatabase(directory),
    unfinishedWrites: () => unfinishedWrites(directory),
    spendEcdhBudget(device: string, until: number): void {
      spendEcdhBudget(directory, device, until);
    },
    unconfirmed: () => unconfirmed(directory),
    /** Moves the deadline and the lease of a job into the past. */
    expireJob(job: string): void {
      using db = new DatabaseSync(join(directory, "data", "main.db"), { timeout: 5000 });
      const result = db
        .prepare(
          `UPDATE jobs SET deadline = unixepoch() - 1,
             lease_expires_at = min(lease_expires_at, unixepoch() - 1) WHERE id = ?`,
        )
        .run(Buffer.from(job, "hex"));
      if (result.changes !== 1) throw new Error("No such job");
    },
    /**
     * 受付の行（`job_client_sessions`）の最後の変更を、サーバの今の時刻から `secondsAgo` 秒前にする（30 日の整理の境界の
     * 試験。サーバは 1 秒ごとの保守で、`logged_out` かつ `changed_at <= 今 − 30 日` の行を消す）。
     */
    ageClientSession(client: string, secondsAgo: number): void {
      using db = new DatabaseSync(join(directory, "data", "main.db"), { timeout: 5000 });
      const result = db
        .prepare("UPDATE job_client_sessions SET changed_at = unixepoch() - ? WHERE client_key = ?")
        .run(secondsAgo, Buffer.from(client, "hex"));
      if (result.changes !== 1) throw new Error("No client session for fixture");
    },
    /** Removes the row of a connection. For a server that is stopped: it reads the rows at its start. */
    loseClientSession(client: string): void {
      using db = new DatabaseSync(join(directory, "data", "main.db"), { timeout: 5000 });
      const result = db
        .prepare("DELETE FROM job_client_sessions WHERE client_key = ?")
        .run(Buffer.from(client, "hex"));
      if (result.changes !== 1) throw new Error("No client session for fixture");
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
      | "RIME_RELAY_CONFIG"
      | "RIME_PUSH_DEV_LOOPBACK_CA_FILE"
      | "LD_PRELOAD"
      | "STORAGE_FAULT_FILE"
      | "RIME_JSON_LOGS"
      | "RUST_LOG",
      string
    >
  > & { RIME_JOB_PROTOCOL?: "legacy" | "shared" | undefined } = {},
): Promise<ReturnType<typeof fixture>> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- generated wasm package
  const wasm = (await import(new URL("rime_wasm.js", pkg).href)) as AccountWasm & {
    initSync(input: { module: Uint8Array }): unknown;
  };
  wasm.initSync({ module: await readFile(new URL("rime_wasm_bg.wasm", pkg)) });
  await removeAbandonedDirectories();
  const directory = await mkdtemp(join(tmpdir(), `rime-device-${process.pid}-`));
  let server: ChildProcess | undefined;
  try {
    const keyFile = join(directory, "master.key");
    await writeFile(keyFile, randomBytes(32), { mode: 0o600 });
    // Keep the old fixtures on API 1 unless the caller selects a mode, including an unset mode.
    const protocol = "RIME_JOB_PROTOCOL" in relay ? relay.RIME_JOB_PROTOCOL : "legacy";
    const env = {
      RIME_MASTER_KEY_FILE: keyFile,
      RIME_DATA_DIR: join(directory, "data"),
      RIME_ADDR: "127.0.0.1:0",
      RIME_PUBLIC_ORIGIN: publicOrigin,
      ...(kitOrigin === undefined ? {} : { RIME_KIT_ORIGIN: kitOrigin }),
      RIME_RELAY_URL: "wss://rime.example/relay",
      RUST_LOG: "info",
      ...relay,
      RIME_JOB_PROTOCOL: protocol,
      RIME_VAPID_PRIVATE_KEY_FILE: join(directory, "vapid.key"),
      REGISTRATION: "invite",
      NO_COLOR: "1",
    };
    const vapidPublicKey = execFileSync(binary, ["vapid", "generate"], {
      env,
      encoding: "utf8",
    }).trim();
    const serverEnv = { ...env, RIME_VAPID_PUBLIC_KEY: vapidPublicKey };
    const invites = Array.from({ length: inviteCount }, () => invite(serverEnv));
    server = spawn(binary, { env: serverEnv, stdio: ["ignore", "pipe", "ignore"] });
    const log: Buffer[] = [];
    const address = await listening(server, log);
    const again = async () => {
      const next = spawn(binary, {
        env: { ...serverEnv, RIME_ADDR: new URL(address).host },
        stdio: ["ignore", "pipe", "ignore"],
      });
      await listening(next, log);
      return next;
    };
    return fixture(
      wasm,
      directory,
      address,
      { server, again },
      invites,
      protocol === "legacy" ? 1 : 2,
      log,
    );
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

export function initial(
  server: ReturnType<typeof fixture>,
  key: DeviceKey,
  storage: DbSource,
  id: string,
  nsec?: string,
) {
  const { wasm, signed } = server;
  return duringRegistration(
    storage,
    { kind: "account", origin: signed(key).origin, expected: key.publicKey },
    async (writer) => {
      const api = registrationClient(signed(key), writer);
      const user = new InitialEnrollment(
        wasm,
        writer,
        api,
        id,
        "user",
        opId(),
        nsec === undefined ? "dkg" : "import",
      );
      const signer = new InitialEnrollment(wasm, writer, api, id, "signer", opId());
      try {
        const both = { user: await user.activate(nsec), signer: await signer.activate() };
        const anchor = wasm.TrustAnchor.first(id, key.publicKey);
        try {
          if (user.enrollmentId === undefined || signer.enrollmentId === undefined)
            throw new Error("missing enrollment");
          await savePairingIdentity(writer, api.origin, key.publicKey, {
            accountId: id,
            senderKey: key.publicKey,
            anchor: anchor.toBytes(),
            user: { ...both.user, enrollmentId: user.enrollmentId },
            signer: { ...both.signer, enrollmentId: signer.enrollmentId },
          });
          await completeRegistration(writer, api.origin, key.publicKey);
        } finally {
          anchor.free();
        }
        return both;
      } finally {
        user.free();
        signer.free();
      }
    },
  );
}

export function fixtureCreateAccount(
  db: DbSource,
  api: ApiClient,
  key: DeviceKey,
  operation: string,
  name: string,
  code?: string,
): Promise<string> {
  return duringRegistration(db, { kind: "account", origin: api.origin, expected: null }, (writer) =>
    createAccount(writer, api, key, operation, name, code),
  );
}

export async function fixtureAccountWriter(db: DbSource, api: ApiClient, key: DeviceKey) {
  const lease = await acquireRegistration(db, {
    kind: "account",
    origin: api.origin,
    expected: key.publicKey,
  });
  return { lease, api: registrationClient(api, lease.writer) };
}

export async function fixtureRecipient(
  ...[wasm, db, api, key, kind]: ConstructorParameters<typeof RecipientEnrollment>
): Promise<RecipientEnrollment> {
  const lease = await acquireRegistration(db, {
    kind: kind === "browser" ? "join" : "kit-receive",
    origin: api.origin,
    expected: await currentDevicePublicKey(db),
  });
  try {
    const recipient = new RecipientEnrollment(
      wasm,
      lease.writer,
      registrationClient(api, lease.writer),
      key,
      kind,
    );
    recipient.retainLease(lease);
    return recipient;
  } catch (error) {
    await lease.end();
    throw error;
  }
}

export async function resumeFixtureRecipient(
  ...[wasm, db, api, key, keep]: Parameters<typeof RecipientEnrollment.restartSigner>
) {
  const lease = await acquireRegistration(db, {
    kind: "join",
    origin: api.origin,
    expected: key.publicKey,
  });
  try {
    const result = await RecipientEnrollment.restartSigner(
      wasm,
      lease.writer,
      registrationClient(api, lease.writer),
      key,
      keep,
    );
    if (result.status === "active") await lease.end();
    else result.attempt.retainLease(lease);
    return result;
  } catch (error) {
    await lease.end();
    throw error;
  }
}

async function supplyFixture<T>(
  db: DbSource,
  api: ApiClient,
  fn: (writer: Writer, scoped: ApiClient) => Promise<T>,
): Promise<T> {
  const current = await currentDevicePublicKey(db);
  return duringRegistration(
    db,
    {
      kind: current === null ? "kit-offer" : "offer",
      origin: api.origin,
      expected: current,
    },
    (writer) => fn(writer, registrationClient(api, writer)),
  );
}

export function fixtureOfferDevice(
  ...[wasm, db, api, ...rest]: Parameters<typeof offerDevice>
): ReturnType<typeof offerDevice> {
  return supplyFixture(db, api, (writer, scoped) => offerDevice(wasm, writer, scoped, ...rest));
}

export function fixtureOfferReshare(
  ...[wasm, db, api, ...rest]: Parameters<typeof offerReshare>
): ReturnType<typeof offerReshare> {
  return supplyFixture(db, api, (writer, scoped) => offerReshare(wasm, writer, scoped, ...rest));
}

export function fixtureFinishReshare(
  ...[db, api, ...rest]: Parameters<typeof finishReshare>
): ReturnType<typeof finishReshare> {
  return supplyFixture(db, api, (writer, scoped) => finishReshare(writer, scoped, ...rest));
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

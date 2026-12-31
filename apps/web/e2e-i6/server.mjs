/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access, typescript/no-unsafe-call, typescript/no-unsafe-argument, typescript/no-unsafe-return, typescript/strict-boolean-expressions, typescript/no-confusing-void-expression, typescript/strict-void-return -- Standalone Chromium fixture uses Playwright/CDP and SQLite values. */
/* oxlint-disable import/max-dependencies, eslint/max-lines -- Loopback server, TLS and durable observation share one fixture. */
import { execFileSync, spawn } from "node:child_process";
import { createECDH, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer as httpsServer } from "node:https";
import { connect } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { createServer as tlsServer, getCACertificates, setDefaultCACertificates } from "node:tls";
import { serveRimeOrigin } from "../../../packages/crypto-interop/tools/rime-origin.ts";

const host = "127.0.0.1";
const base = Number(process.env["RIME_I6_C3_PORT_BASE"]);
export const webOrigin = `https://${host}:${base}`;
export const kitOrigin = `http://${host}:${base + 1}`;
export const relayUrl = `wss://${host}:${base}/relay`;
/** Used only when the app, the API and the kit page each have an origin of their own (t528). */
const separateApiOrigin = `https://${host}:${base + 3}`;
const target = process.env["CARGO_TARGET_DIR"];
const binary = join(target, "debug", "rime-server");

function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const exited = once(child, "exit");
  child.kill();
  return exited;
}

async function pointBuild(root, link, mode) {
  const suffix = mode === "legacy" || mode === "separate" ? `-${mode}` : "";
  await symlink(root + suffix, link + ".next");
  await rename(link + ".next", link);
}

async function listen(server, port = 0) {
  server.listen(port, host);
  await once(server, "listening");
  return server.address().port;
}

function upstreamPort(child) {
  return new Promise((resolve, reject) => {
    child.once("error", () => reject(new Error("Could not start rime-server")));
    child.once("exit", (code) => reject(new Error(`rime-server exited with code ${code}`)));
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      const match = /addr=127\.0\.0\.1:(\d+)/u.exec(line);
      if (match?.[1]) resolve(Number(match[1]));
    });
  });
}

function tunnel(credentials, upstream, sockets, lost) {
  const server = tlsServer(credentials, (client) => {
    const backend = connect(upstream, host);
    client.pipe(backend).pipe(client);
    client.on("error", () => backend.destroy());
    backend.on("error", () => client.destroy());
    client.on("close", () => backend.destroy());
    backend.on("close", () => client.destroy());
  });
  server.on("connection", (socket) => {
    if (lost()) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  return server;
}

function pushAddress(port) {
  const key = createECDH("prime256v1").generateKeys();
  return {
    endpoint: `https://${host}:${port}/${randomBytes(16).toString("hex")}`,
    keys: { p256dh: key.toString("base64url"), auth: randomBytes(16).toString("base64url") },
  };
}

// oxlint-disable-next-line eslint/max-lines-per-function -- Fixture initialization and its cleanup own the same resources.
export async function startServer(protocol, separate = false) {
  const apiOrigin = separate ? separateApiOrigin : webOrigin;
  const relay = `${apiOrigin.replace("https:", "wss:")}/relay`;
  const directory = await mkdtemp(join(target, "i6-c3", "case-"));
  const trusted = getCACertificates("default");
  const listeners = [];
  const sockets = new Set();
  let child;
  let db;
  let lost = false;
  async function close() {
    const exited = stop(child);
    db?.close();
    for (const socket of sockets) socket.destroy();
    await Promise.all(
      listeners.map(
        (server) =>
          new Promise((done) => {
            server.close(() => done());
            server.closeAllConnections?.();
          }),
      ),
    );
    await exited;
    setDefaultCACertificates(trusted);
    await rm(directory, { recursive: true, force: true });
  }

  function keep(server) {
    listeners.push(server);
    return server;
  }

  try {
    const web = join(directory, "web");
    const kitRoot = join(directory, "kit");
    const serveBuilds = (
      mode,
      webBuild = process.env["RIME_WEB_BUILD_DIR"],
      kitBuild = process.env["RIME_KIT_BUILD_DIR"],
    ) => Promise.all([pointBuild(webBuild, web, mode), pointBuild(kitBuild, kitRoot, mode)]);
    await serveBuilds(separate ? "separate" : protocol);
    const tls = process.env["RIME_C3_TLS"];
    const [cert, tlsKey] = await Promise.all([
      readFile(join(tls, "cert.pem")),
      readFile(join(tls, "key.pem")),
    ]);
    setDefaultCACertificates([...trusted, cert.toString()]);
    // Real server registration and encryption are exercised, but CDP controls exactly
    // when a delivery wakes each SW. No commercial Push service is contacted.
    const push = keep(
      httpsServer({ cert, key: tlsKey }, (request, response) => {
        request.resume();
        request.once("end", () => response.writeHead(201).end());
      }),
    );
    const pushPort = await listen(push);
    const master = join(directory, "master.key");
    await writeFile(master, randomBytes(32), { mode: 0o600 });
    const env = {
      RIME_ADDR: `${host}:0`,
      RIME_MASTER_KEY_FILE: master,
      RIME_DATA_DIR: directory,
      RIME_PUBLIC_ORIGIN: apiOrigin,
      RIME_KIT_ORIGIN: kitOrigin,
      ...(separate && { RIME_APP_ORIGIN: webOrigin }),
      RIME_RELAY_URL: relay,
      ...(protocol === "default" ? {} : { RIME_JOB_PROTOCOL: protocol }),
      RIME_PUSH_DEV_LOOPBACK_CA_FILE: join(tls, "cert.der"),
      // Lets the server dial a loopback relay named by a nostrconnect:// URI.
      RIME_RELAY_DEV_LOOPBACK_CA_FILE: join(tls, "cert.der"),
      RIME_VAPID_PRIVATE_KEY_FILE: join(directory, "vapid.key"),
      REGISTRATION: "open",
      RUST_LOG: "rime_server=info",
      NO_COLOR: "1",
    };
    env.RIME_VAPID_PUBLIC_KEY = execFileSync(binary, ["vapid", "generate"], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    child = spawn(binary, [], { env, stdio: ["ignore", "pipe", "ignore"] });
    const port = await upstreamPort(child);
    const upstream = `${host}:${port}`;
    let stopAfterClaim = false;
    let held = false;
    const refusals = [];
    const api = {
      hold(method, path) {
        if (!stopAfterClaim || method !== "POST" || !path.endsWith("/steps")) return false;
        held = true;
        return true;
      },
      response(method, path, status, { authorization = "" }) {
        if (![401, 403].includes(status)) return;
        const key = /key=([0-9a-f]{64}),/u.exec(authorization)?.[1];
        refusals.push({ key, job: /^\/v1\/jobs\/([0-9a-f]{64})\//u.exec(path)?.[1] });
      },
    };
    // With three origins the app's and the kit's hosts have files only: port 1 answers nothing, and a call that
    // still goes to a page's own origin is recorded.
    const strays = [];
    const files = {
      hold(method, path) {
        strays.push(`${method} ${path}`);
        return false;
      },
      response() {},
    };
    const serve = async (at, root, observe, to = upstream) => {
      const server = keep(
        serveRimeOrigin({ listen: `${host}:${at}`, upstream: to, root }, observe),
      );
      await once(server, "listening");
    };
    if (separate) {
      const nothing = join(directory, "no-files");
      await mkdir(nothing);
      await serve(base + 4, nothing, api);
      await listen(keep(tunnel({ cert, key: tlsKey }, base + 4, sockets, () => lost)), base + 3);
      await serve(base + 2, web, files, `${host}:1`);
      await serve(base + 1, kitRoot, files, `${host}:1`);
    } else {
      await serve(base + 2, web, api);
      await serve(base + 1, kitRoot);
    }
    await listen(keep(tunnel({ cert, key: tlsKey }, base + 2, sockets, () => lost)), base);
    db = new DatabaseSync(join(directory, "main.db"), { readOnly: true });
    const local = new DatabaseSync(join(directory, "local.db"), { readOnly: true });
    const latest = db.prepare(
      `SELECT lower(hex(id)) AS job, lower(hex(account_id)) AS account, deadline, state, fence,
              lower(hex(device_key)) AS owner, lease_expires_at AS expires,
              lower(hex(response_id)) AS response, user_signature IS NOT NULL AS signed
       FROM jobs WHERE client_key = unhex(?) AND outbound_device IS NULL ORDER BY rowid DESC LIMIT 1`,
    );
    const start = async (mode, executable = binary) => {
      const next = { ...env, RIME_ADDR: upstream };
      if (mode === "default") delete next.RIME_JOB_PROTOCOL;
      else next.RIME_JOB_PROTOCOL = mode;
      child = spawn(executable, [], {
        env: next,
        stdio: ["ignore", "pipe", "ignore"],
      });
      await upstreamPort(child);
    };
    return {
      apiOrigin,
      relayUrl: relay,
      /** API and Relay calls that reached the app's or the kit's own origin although the API has another one. */
      strays: () => [...strays],
      close: async () => {
        local.close();
        await close();
      },
      async restart(mode, executable = binary) {
        await stop(child);
        await start(mode, executable);
      },
      async repairRelease(account) {
        await stop(child);
        try {
          return execFileSync(binary, ["repair", "release", account], { env, encoding: "utf8" });
        } finally {
          await start(protocol);
        }
      },
      serveBuilds,
      serveKit(root) {
        return pointBuild(root, kitRoot, "shared");
      },
      state: () => [
        ...db
          .prepare(`SELECT
          (SELECT count(*) FROM jobs) AS jobs,
          (SELECT count(*) FROM jobs WHERE lease_id IS NOT NULL) AS leases,
          (SELECT count(*) FROM job_client_sessions) AS sessions,
          (SELECT count(*) FROM sync_entries) AS head,
          (SELECT count(*) FROM sync_epochs) AS epochs,
          (SELECT count(*) FROM shared_job_accounts) AS markers`)
          .all(),
        ...local
          .prepare(`SELECT
          (SELECT count(*) FROM shared_job_accounts) AS markers,
          (SELECT count(*) FROM job_binding_intents) AS bindings,
          (SELECT count(*) FROM shared_log_intents) AS intents`)
          .all(),
      ],
      rulesInLog: () =>
        db
          .prepare("SELECT entry FROM sync_entries ORDER BY seq")
          .all()
          .map(({ entry }) => {
            const { kind, header, record } = JSON.parse(Buffer.from(entry).toString("utf8"));
            return { kind, rules: (header ?? record.header).rules_id };
          }),
      kitPath: (name) => join(directory, name),
      pushAddress: () => pushAddress(pushPort),
      keys: () =>
        db
          .prepare(
            "SELECT purpose, lower(hex(public_key)) AS key FROM account_keys ORDER BY purpose",
          )
          .all(),
      membership: () =>
        db
          .prepare(
            `SELECT name, state, kit_generation AS kit, lower(hex(device_key)) AS key
         FROM devices ORDER BY rowid`,
          )
          .all(),
      latest: (client) => latest.get(client),
      stateOf: (job) => db.prepare("SELECT state FROM jobs WHERE id = unhex(?)").get(job).state,
      subscribed: (key) =>
        db
          .prepare("SELECT count(*) AS n FROM push_subscriptions WHERE device_key = unhex(?)")
          .get(key).n === 1,
      /** t568: nothing at these addresses answers: files, API and Relay. The browser still says that it is online. */
      lose(on) {
        lost = on;
        if (on) for (const socket of sockets) socket.destroy();
      },
      hold: (on) => {
        stopAfterClaim = on;
      },
      held: () => held,
      /** How often the server refused this device when it asked about this job. */
      refusals: (key, job) =>
        refusals.filter((refused) => refused.key === key && refused.job === job).length,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

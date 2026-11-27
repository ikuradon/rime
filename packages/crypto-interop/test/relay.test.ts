import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import {
  finalizeEvent,
  generateSecretKey,
  getPublicKey,
  nip44,
  Relay,
  type Event,
} from "nostr-tools";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";

const root = fileURLToPath(new URL("../../../", import.meta.url));
let server: ChildProcess | undefined;
let configDir: string | undefined;
let address: string;
let relayInfo: Response;

beforeAll(async () => {
  execFileSync("cargo", ["build", "--locked", "-p", "rime-server", "--target-dir", "target"], {
    cwd: root,
    stdio: "inherit",
    timeout: 180_000,
  });
  const executable = process.platform === "win32" ? "rime-server.exe" : "rime-server";
  configDir = await mkdtemp(join(tmpdir(), "rime-relay-"));
  const configPath = join(configDir, "relay.json");
  await writeFile(configPath, JSON.stringify({ relay: { max_subscriptions: 1 } }));
  const env = {
    ...process.env,
    RIME_ADDR: "127.0.0.1:0",
    RIME_RELAY_CONFIG: configPath,
    RUST_LOG: "info",
    NO_COLOR: "1",
  };
  const child = spawn(
    fileURLToPath(new URL(`../../../target/debug/${executable}`, import.meta.url)),
    {
      env,
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  server = child;
  await once(child, "spawn");
  const lines = createInterface({ input: child.stdout });
  for await (const line of lines) {
    const bound = /addr=(127\.0\.0\.1:[0-9]+)/u.exec(line)?.[1];
    if (bound !== undefined) {
      address = bound;
      // Binding the listener precedes polling the HTTP server. Use the NIP-11
      // request as a readiness barrier before starting the WebSocket timers.
      relayInfo = await fetch(`http://${address}/relay`, {
        headers: { Accept: "application/nostr+json" },
        signal: AbortSignal.timeout(5000),
      });
      return;
    }
  }
  throw new Error("rime-server exited before reporting its bound address");
}, 185_000);

afterAll(async () => {
  if (server?.exitCode === null && server.signalCode === null) {
    const exited = once(server, "exit");
    server.kill();
    await exited;
  }
  if (configDir !== undefined) {
    await rm(configDir, { recursive: true, force: true });
  }
});

test("nostr-tools publishes, subscribes and receives rejection reasons", async () => {
  const url = `ws://${address}/relay`;
  const publisher = new Relay(url);
  const subscriber = new Relay(url);
  try {
    await Promise.all([
      publisher.connect({ timeout: 2000 }),
      subscriber.connect({ timeout: 2000 }),
    ]);

    const peer = generateSecretKey();
    const recipient = getPublicKey(generateSecretKey());
    const conversationKey = nip44.v2.utils.getConversationKey(peer, recipient);
    const content = nip44.v2.encrypt(
      JSON.stringify({ id: "interop", method: "ping", params: [] }),
      conversationKey,
    );
    const request = finalizeEvent(
      {
        created_at: Math.floor(Date.now() / 1000),
        kind: 24_133,
        tags: [["p", recipient]],
        content,
      },
      peer,
    );

    const eose = Promise.withResolvers<void>();
    const live = Promise.withResolvers<Event>();
    const sub = subscriber.subscribe([{ kinds: [24_133], "#p": [recipient], limit: 0 }], {
      oneose: eose.resolve,
      onevent: live.resolve,
      eoseTimeout: 20_000,
    });
    await eose.promise;

    const note = finalizeEvent(
      { created_at: request.created_at, kind: 1, tags: [], content: "a note" },
      peer,
    );
    await expect(publisher.publish(note)).rejects.toThrow(/restricted:/u);
    await expect(publisher.publish({ ...request, sig: note.sig })).rejects.toThrow(/invalid:/u);
    await expect(publisher.publish(request)).resolves.toBe("");
    await expect(live.promise).resolves.toEqual(request);
    sub.close();
  } finally {
    publisher.close();
    subscriber.close();
  }
}, 10_000);

test("the WebSocket endpoint serves a NIP-11 document", async () => {
  expect(relayInfo.ok).toBe(true);
  expect(relayInfo.headers.get("content-type")).toBe("application/nostr+json");
  expect(relayInfo.headers.get("access-control-allow-origin")).toBe("*");
  await expect(relayInfo.json()).resolves.toMatchObject({
    supported_nips: [1, 11, 46],
    limitation: { max_subscriptions: 1 },
  });
});

test("malformed commands receive NOTICE and invalid subscriptions receive CLOSED", async () => {
  const relay = await Relay.connect(`ws://${address}/relay`, { timeout: 2000 });
  try {
    const notice = Promise.withResolvers<string>();
    relay.onnotice = notice.resolve;
    await relay.send("invalid JSON");
    await expect(notice.promise).resolves.toMatch(/^invalid:/u);

    const closed = Promise.withResolvers<string>();
    relay.subscribe([{ "#p": ["invalid pubkey"] }], { onclose: closed.resolve });
    await expect(closed.promise).resolves.toMatch(/^invalid:/u);

    const eose = Promise.withResolvers<void>();
    relay.subscribe([{}], { oneose: eose.resolve });
    await eose.promise;

    const overLimit = Promise.withResolvers<string>();
    relay.subscribe([{}], { onclose: overLimit.resolve });
    await expect(overLimit.promise).resolves.toMatch(/^restricted:/u);
  } finally {
    relay.close();
  }
});

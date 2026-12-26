// oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function -- C2 cases share one live server and two real clients
// oxlint-disable vitest/no-conditional-in-test -- fault injection callbacks select a device and HTTP step
import { setTimeout as delay } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { afterAll, beforeAll, describe, expect, test, vi } from "vite-plus/test";
import { BunkerSigner, createNostrConnectURI, parseBunkerInput } from "nostr-tools/nip46";
import { SimplePool, type SubscribeManyParams } from "nostr-tools/pool";
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
import * as nip04 from "nostr-tools/nip04";
import { v2 as nip44 } from "nostr-tools/nip44";

import type {
  ClientSessionList,
  DeviceList,
  JobClaim,
  JobOutcome,
  PushMessage,
  SyncRecords,
} from "../../api-types/src/index.ts";
import { requestUrl } from "../../../apps/web/src/lib/account/integration-support.ts";
import {
  devices,
  openCurrentDevice,
  revokeDevice,
} from "../../../apps/web/src/lib/account/index.ts";
import { ApiClient, opId } from "../../../apps/web/src/lib/api/index.ts";
import {
  dispose,
  owner,
  pair,
  rotate,
  rotationVersion,
  current,
  append,
} from "../../../apps/web/src/lib/sync/integration-support.ts";
import {
  Signer,
  type Approval,
  type PushResult,
  type SignerOptions,
} from "../../../apps/web/src/lib/signer/index.ts";
import type { Permissions } from "../../../apps/web/src/lib/policy/index.ts";
import {
  ApprovalMailbox,
  loadPairingIdentity,
  withJobWriter,
} from "../../../apps/web/src/lib/storage/index.ts";
import { openPermissionLog } from "../../../apps/web/src/lib/sync/index.ts";
import {
  createKit,
  device as rosterDevice,
  recover,
} from "../../../apps/web/src/lib/sync/recovery.integration-support.ts";
import { e2eEnabled, jobOf, launchSignerFixture, rustClient } from "./signer-fixture.ts";
import { ServerClock } from "../../../apps/web/src/lib/worker/clock.ts";
import { PushHandler } from "../../../apps/web/src/lib/worker/handler.ts";
import { SharedLocks } from "../../../apps/web/src/lib/worker/handoff-e2e-locks.ts";
import { openWorkerSession } from "../../../apps/web/src/lib/worker/session.ts";
import {
  runtime,
  syncClock,
  useWorkerConnection,
} from "../../../apps/web/src/lib/worker/session-runtime.ts";
import type { WorkerEvent } from "../../../apps/web/src/lib/worker/diagnostics.ts";

vi.hoisted(() => {
  // I6 §6.1: the legacy C2 states the legacy server and API 1 explicitly (the shared C2 states API 2).
  vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "1");
});

const permissions: Permissions = {
  methods: [
    "get_public_key",
    "ping",
    "sign_event",
    "nip04_decrypt",
    "nip04_encrypt",
    "nip44_encrypt",
    "nip44_decrypt",
    "switch_relays",
  ],
  kinds: [{ from: 1, to: 1 }],
};
const WAIT = 120_000;
const draft = () => ({
  kind: 1,
  created_at: Math.floor(Date.now() / 1000),
  content: "signed via Rime",
  tags: [],
});

function isPush(value: unknown): value is PushMessage {
  return (
    value !== null &&
    typeof value === "object" &&
    "type" in value &&
    typeof value.type === "string" &&
    ["job", "enrollment", "devices_changed", "sync", "revoked"].includes(value.type)
  );
}

async function signedMessage(signer: BunkerSigner, user: string): Promise<void> {
  const message = draft();
  const event = await signer.signEvent(message);
  const independent = {
    kind: event.kind,
    created_at: event.created_at,
    content: event.content,
    tags: event.tags,
    id: event.id,
    sig: event.sig,
    pubkey: event.pubkey,
  };
  expect(verifyEvent(independent)).toBe(true);
  expect(independent).toMatchObject({ ...message, pubkey: user });
}

const approveAll: NonNullable<SignerOptions["approve"]> = () =>
  Promise.resolve({ kind: "allow", permissions });

function deliver(_device: number, message: PushMessage, signer: Signer): Promise<PushResult> {
  return signer.handlePush(message);
}

function primaryOnly(device: number, message: PushMessage, signer: Signer): Promise<PushResult> {
  return message.type === "job" && device !== 1
    ? Promise.resolve({ kind: "ignored" })
    : signer.handlePush(message);
}

function corruptSync(seq: number): typeof fetch {
  return async (input, options) => {
    const response = await fetch(input, options);
    if (!response.ok || !requestUrl(input).includes("/v1/sync/records/after/")) return response;
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- genuine server response
    const page: SyncRecords = await response.json();
    for (const entry of page.records) {
      if (entry.kind === "record" && entry.record.header.seq === seq)
        entry.record.header.sig = "0".repeat(128);
    }
    return Response.json(page);
  };
}

function backupOnly(device: number, message: PushMessage, signer: Signer): Promise<PushResult> {
  return message.type === "job" && device === 1
    ? Promise.resolve({ kind: "ignored" })
    : signer.handlePush(message);
}

function relayCandidatesFor(scenario: string, relay: string): string[] {
  if (scenario === "switch-success") return [relay, "ws://127.0.0.1:1"];
  if (scenario === "switch-failure") return [`${relay}-unavailable`];
  return [];
}

function required<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Missing fixture value");
  return value;
}

async function bunkerPointer(uri: string) {
  return required(await parseBunkerInput(uri));
}

function signerPair(roster: DeviceList, key: string): string {
  return required(rosterDevice(roster, key)?.pairs.find(({ purpose }) => purpose === "signer"))
    .pair_id;
}

function withChangedIv(box: string, index: number, mask: number): string {
  const [ciphertext, encoded] = box.split("?iv=");
  const iv = Buffer.from(required(encoded), "base64");
  iv[index] = required(iv[index]) ^ mask;
  return `${required(ciphertext)}?iv=${iv.toString("base64")}`;
}

function pushTo(signer: Signer) {
  return async (payload: unknown): Promise<void> => {
    if (!isPush(payload)) throw new Error("Unexpected decrypted push");
    await signer.handlePush(payload);
  };
}

function observeClaimPairs(signerPairs: string[]): typeof fetch {
  return inspectJobs(0, async (_index, post) => {
    const reply = await post.send();
    if (post.action === "claim" && reply.ok) {
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- genuine server JobClaim
      const { signer_pair }: JobClaim = await reply.clone().json();
      signerPairs.push(signer_pair);
    }
    return reply;
  });
}

type JobPush = Extract<PushMessage, { type: "job" }>;

interface JobPost {
  id: string;
  action: string;
  body: unknown;
  send(): Promise<Response>;
}

type Intercept = (device: number, post: JobPost) => Promise<Response>;
const forwardJob: Intercept = (_device, post) => post.send();
const ignore = (): Promise<PushResult> => Promise.resolve({ kind: "ignored" });

function pausedComplete() {
  const paused = Promise.withResolvers<string>();
  const wake = Promise.withResolvers<void>();
  const intercept: Intercept = async (device, post) => {
    if (device === 1 && post.action === "complete") {
      paused.resolve(post.id);
      await wake.promise;
    }
    return post.send();
  };
  return { paused: paused.promise, resume: wake.resolve, intercept };
}

function stepOf(body: unknown): string | undefined {
  if (typeof body === "object" && body !== null && "step" in body && typeof body.step === "string")
    return body.step;
  return undefined;
}

function inspectJobs(index: number, intercept: Intercept): typeof fetch {
  return (input, init) => {
    const send = () => fetch(input, init);
    const match = /^\/v1\/jobs\/([0-9a-f]{64})\/(\w+)$/u.exec(new URL(requestUrl(input)).pathname);
    const bytes = init?.body;
    if (match?.[1] === undefined || match[2] === undefined || !(bytes instanceof Uint8Array))
      return send();
    const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return intercept(index, { id: match[1], action: match[2], body, send });
  };
}

function sendNip46(
  pool: SimplePool,
  relay: string,
  secret: Uint8Array,
  signer: string,
  message: object,
) {
  const content = nip44.encrypt(
    JSON.stringify(message),
    nip44.utils.getConversationKey(secret, signer),
  );
  return Promise.any(
    pool.publish(
      [relay],
      finalizeEvent({ ...draft(), kind: 24133, tags: [["p", signer]], content }, secret),
    ),
  );
}

test.skipIf(!e2eEnabled)(
  "production legacy session completes a relay request through the approval mailbox",
  async () => {
    const fixture = await launchSignerFixture(true, "legacy");
    const { server } = fixture;
    const trusted = getCACertificates("default");
    setDefaultCACertificates([...trusted, fixture.ca]);
    const pool = new SimplePool({ enablePing: false });
    const device = await owner(server, 0);
    try {
      await rotate(device.log, await rotationVersion(device.log, device.key.publicKey));
      const issued = await device.log.issueBunkerSecret(await current(device.log));
      if (issued.result !== "appended") throw new Error("Missing bunker secret");
      const api = server.signed(device.key);
      const { signer_key: signerKey } = await devices(api);
      const mailbox = new ApprovalMailbox(device.db, server.publicOrigin);
      const clock = new ServerClock();
      const locks = new SharedLocks();
      useWorkerConnection(device.db);
      expect((await runtime(server.address)).protocol).toBe(1);
      const failures: unknown[] = [];
      const open = openWorkerSession(server.address, clock);
      const worker = new PushHandler({
        open,
        locks,
        notifier: { show: () => Promise.resolve(), close: () => Promise.resolve() },
        now: () => clock.now(),
        syncClock: syncClock(server.address, clock),
        approvalMailbox: mailbox,
        approvalChannel: { postMessage() {} },
        accountChannel: { postMessage() {} },
        report: (_, error) => {
          failures.push(error);
        },
      });
      const delivered = Promise.withResolvers<{ jobId: string; processed: Promise<void> }>();
      await fixture.push.subscribe(api, (message) => {
        if (!isPush(message) || message.type !== "job") return Promise.resolve();
        const processed = worker.handle(message);
        delivered.resolve({ jobId: message.job_id, processed });
        return processed;
      });
      await delay(1100);
      await sendNip46(pool, await fixture.invitation(api), generateSecretKey(), signerKey, {
        id: "production-legacy-connect",
        method: "connect",
        params: [signerKey, issued.secret],
      });
      const { jobId, processed } = await delivered.promise;
      const ids = { accountId: device.account, jobId };
      const ticket = await mailbox.get(ids);
      await expect
        .poll(() => mailbox.read(ids, ticket), { timeout: 8000 })
        .toMatchObject({ type: "approval.pending" });
      const pending = await mailbox.read(ids, ticket);
      if (pending?.type !== "approval.pending") throw new Error("Missing pending approval");
      await mailbox.decide({
        type: "approval.decide",
        ...ids,
        attempt: pending.attempt,
        approval: { kind: "allow", permissions },
      });
      await processed;
      expect(failures).toEqual([]);
      expect(await api.request("GET", `/v1/jobs/${jobId}/outcome`)).toMatchObject({
        state: "completed",
      });

      const observed: WorkerEvent[] = [];
      await withJobWriter(locks, jobId, jobId, async (writer) => {
        if (writer === null) throw new Error("Missing test job writer");
        const session = await open({
          approve: approveAll,
          signal: new AbortController().signal,
          releaseSignal: AbortSignal.abort(),
          writer,
          trace: (event) => {
            observed.push(event);
          },
        });
        session?.close();
        expect(session).toBeNull();
      });
      expect(observed).toEqual(["session-current-rejected"]);
    } finally {
      pool.destroy();
      dispose(device);
      await server.close();
      setDefaultCACertificates(trusted);
    }
  },
  30_000,
);

class ReadyPool extends SimplePool {
  ready = Promise.withResolvers<void>();
  synced = new Set<string>();

  override subscribe(...args: Parameters<SimplePool["subscribe"]>) {
    const [relays, filter, params] = args;
    const wrapped: SubscribeManyParams = {
      ...params,
      oneose: () => {
        params.oneose?.();
        for (const relay of relays) this.synced.add(relay);
        this.ready.resolve();
      },
    };
    return super.subscribe(relays, filter, wrapped);
  }
}

describe.skipIf(!e2eEnabled)("NIP-46 over the embedded relay and Web Push", () => {
  let fixture: Awaited<ReturnType<typeof launchSignerFixture>>;
  /** Where a new app finds the relay. */
  let invitation: string;
  let d1: Awaited<ReturnType<typeof owner>>;
  let d2: Awaited<ReturnType<typeof pair>>;
  let primary: Signer;
  let backup: Signer;
  let disconnectBackupPush: () => Promise<void>;
  let userKey: string;
  let signerKey: string;
  let candidates: string[] = [];
  let allow = approveAll;
  let route = deliver;
  let intercept = forwardJob;
  const trusted = getCACertificates("default");
  const pool = new SimplePool({ enablePing: false });
  // Each ticket makes an address, and so a connection, of its own. An unused one must not count for the next tests.
  pool.idleTimeout = 500;
  const notify: { device: number; message: PushMessage; result: PushResult }[] = [];
  const arrivals: JobPush[] = [];

  async function addDevice(device: typeof d2, index: number) {
    const api = fixture.server.signed(
      device.key,
      inspectJobs(index, (deviceNumber, post) => intercept(deviceNumber, post)),
    );
    const signer = new Signer({
      api,
      userKey,
      signerKey,
      accountId: d1.account,
      db: device.db,
      log: device.log,
      wasm: fixture.wasm,
      approve: (notice, signal) => allow?.(notice, signal) ?? Promise.resolve({ kind: "deny" }),
      relayCandidates: () => candidates,
    });
    const disconnectPush = await fixture.push.subscribe(api, async (payload) => {
      if (!isPush(payload)) throw new Error("Unexpected decrypted push");
      if (payload.type === "job") arrivals.push(payload);
      const result = await route(index, payload, signer);
      notify.push({ device: index, message: payload, result });
    });
    return { signer, disconnectPush };
  }

  beforeAll(async () => {
    fixture = await launchSignerFixture(true, "legacy", false, { manyApps: true });
    setDefaultCACertificates([...trusted, fixture.ca]);
    d1 = await owner(fixture.server, 0);
    const { user_key, signer_key } = await devices(fixture.server.signed(d1.key));
    userKey = user_key;
    signerKey = signer_key;
    await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
    ({ signer: primary } = await addDevice(d1, 1));
    invitation = await fixture.invitation(fixture.server.signed(d1.key));
    // The real server refreshes its local signer watch on its one-second tick.
    await delay(1100);
  }, 30_000);

  afterAll(async () => {
    pool.destroy();
    await fixture?.server.close();
    dispose(...[d1, d2].filter(Boolean));
    setDefaultCACertificates(trusted);
  });

  async function bunker(key = generateSecretKey(), uri?: string): Promise<BunkerSigner> {
    const client = await bunkerSession(key, uri);
    await client.connect();
    return client;
  }

  async function bunkerSession(key: Uint8Array, uri?: string): Promise<BunkerSigner> {
    const pointer = await bunkerPointer(uri ?? (await primary.createBunkerUri()));
    return BunkerSigner.fromBunker(key, pointer, { pool, timeout: WAIT });
  }

  async function ensureBackup(): Promise<void> {
    if (backup !== undefined) return;
    d2 = await pair(fixture.server, d1.account, d1, (await current(d1.log)).anchor);
    await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
    ({ signer: backup, disconnectPush: disconnectBackupPush } = await addDevice(d2, 2));
  }

  async function incomingJob(
    key: Uint8Array,
    request: object,
    existing = new Set(arrivals.map((message) => message.job_id)),
  ): Promise<JobPush> {
    await sendNip46(pool, invitation, key, signerKey, request);
    const nextJob = () => arrivals.find((message) => !existing.has(message.job_id));
    await expect.poll(nextJob, { timeout: 6_000 }).toBeDefined();
    return required(nextJob());
  }

  test("legacy announces API 1, refuses API 2 and publishes checkpoint v2 after a rotation", async () => {
    expect(fixture.protocol).toBe("legacy");
    expect(fixture.api).toBe(1);
    expect(await fixture.server.signed().server()).toMatchObject({ api_version: 1 });
    const shared = new ApiClient(
      fixture.server.publicOrigin,
      2,
      d1.key,
      undefined,
      fixture.server.address,
    );
    await expect(shared.server()).rejects.toMatchObject({ code: "protocol_mismatch" });
    await expect(shared.request("GET", "/v1/sync/records/after/0")).rejects.toMatchObject({
      code: "unavailable",
    });
    // A checkpoint v2 carries no shared state; v3 (shared) always does.
    expect((await current(d1.log)).shared).toBeUndefined();
  });

  test("js_bunker_connect and js_get_public_key", async () => {
    const client = await bunker();
    expect(client.bp.pubkey).toBe(signerKey);
    expect(await client.getPublicKey()).toBe(userKey);
    await client.close();
  });

  test("nostr-tools reconnects with the same client key without changing permissions or generation", async () => {
    const key = generateSecretKey();
    const uri = await primary.createBunkerUri();
    await (await bunker(key, uri)).close();
    const freshUri = await primary.createBunkerUri();
    const unusedSecret = required(new URL(freshUri).searchParams.get("secret"));
    const noSecret = new URL(uri);
    noSecret.searchParams.delete("secret");
    const clientKey = getPublicKey(key);
    const api = fixture.server.signed(d1.key);
    const sessions = () => api.request<ClientSessionList>("GET", "/v1/sessions");
    const before = await sessions();
    // The device records the finished connection just after its answer.
    await expect
      .poll(async () => (await current(d1.log)).clients.get(clientKey)?.connected)
      .toBe(true);
    const grants = (await current(d1.log)).clients.get(clientKey);
    const approve = allow;
    const unexpectedlyAsked = new Error("Reconnect requested approval");
    allow = () => Promise.reject(unexpectedlyAsked);
    try {
      await (await bunker(key, uri)).close();
      const client = await bunker(key, noSecret.href);
      try {
        await expect(
          client.sendRequest("connect", [signerKey, unusedSecret, "sign_event:2222"]),
        ).resolves.toBe("ack");
      } finally {
        await client.close();
      }
      expect(await sessions()).toEqual(before);
      const snapshot = await current(d1.log);
      expect(snapshot.clients.get(clientKey)).toEqual(grants);
      expect(snapshot.secrets.has(unusedSecret)).toBe(true);
      expect(grants?.connected).toBe(true);
    } finally {
      allow = approve;
    }
  });

  test("a client known to B cannot reconnect to another B or bypass a block in the permission log", async () => {
    const { server, wasm, push } = fixture;
    const other = await owner(server, 2);
    const api = server.signed(other.key);
    const key = generateSecretKey();
    const uri = await primary.createBunkerUri();
    const first = await bunker(key, uri);
    try {
      await rotate(other.log, await rotationVersion(other.log, other.key.publicKey));
      const { signer_key: otherB, user_key: otherA } = await devices(api);
      const signer = new Signer({
        api,
        db: other.db,
        accountId: other.account,
        userKey: otherA,
        signerKey: otherB,
        log: other.log,
        wasm,
      });
      const disconnect = await push.subscribe(api, pushTo(signer));
      const second = BunkerSigner.fromBunker(
        key,
        {
          ...(await bunkerPointer(uri)),
          pubkey: otherB,
          relays: [await fixture.invitation(api)],
        },
        { pool, timeout: 8000 },
      );
      try {
        // The real server refreshes its signer watch on its one-second tick.
        await delay(1100);
        await expect(first.sendRequest("connect", [otherB])).resolves.toBe("ack");
        await expect(second.connect()).rejects.toThrow("secret_used");
        await expect(second.sendRequest("connect", [otherB])).rejects.toThrow("secret_required");
        expect(await api.request<ClientSessionList>("GET", "/v1/sessions")).toEqual({
          sessions: [],
        });
      } finally {
        await second.close();
        await disconnect();
      }

      const clientKey = getPublicKey(key);
      await append(d1.log, {
        kind: "restrict",
        client: clientKey,
        effect: { kind: "block" },
        operationId: opId(),
      });
      const { sessions } = await server
        .signed(d1.key)
        .request<ClientSessionList>("GET", "/v1/sessions");
      expect(sessions.find((row) => row.client_key === clientKey)?.state).toBe("known");
      await expect(first.sendRequest("connect", [signerKey])).rejects.toThrow("blocked");
    } finally {
      await first.close();
      dispose(other);
    }
  });

  test("a real claim made stale by logout is released before any reconnect response", async () => {
    const key = generateSecretKey();
    await (await bunker(key)).close();
    const clientKey = getPublicKey(key);
    const api = fixture.server.signed(d1.key);
    const { sessions } = await api.request<ClientSessionList>("GET", "/v1/sessions");
    const before = required(sessions.find((row) => row.client_key === clientKey));
    route = ignore;
    const actions: string[] = [];
    let claimedGeneration: number | undefined;
    try {
      const job = await incomingJob(key, { id: opId(), method: "connect", params: [signerKey] });
      intercept = async (_device, post) => {
        if (post.id !== job.job_id) return post.send();
        actions.push(post.action);
        const reply = await post.send();
        if (post.action === "claim" && reply.ok) {
          // oxlint-disable-next-line typescript/no-unsafe-assignment -- genuine claim held until the generation advances
          const claim: JobClaim = await reply.clone().json();
          claimedGeneration = claim.client_generation;
          await api.request("POST", "/v1/sessions/end", {
            op_id: opId(),
            account_id: d1.account,
            client_key: clientKey,
            end: "logout",
            expected_generation: before.generation,
          });
        }
        return reply;
      };
      expect(await primary.handlePush(job)).toEqual({ kind: "released" });
      expect(claimedGeneration).toBe(before.generation);
      expect(actions).toEqual(["claim", "release"]);
      const outcome = await api.request<JobOutcome>("GET", `/v1/jobs/${job.job_id}/outcome`);
      expect(outcome).toMatchObject({ state: "open", session_applied: false });
      expect(outcome.lease_expires_at).toBeUndefined();
      expect(outcome.response_event_id).toBeUndefined();
    } finally {
      intercept = forwardJob;
      route = deliver;
    }
  });

  test("js_ping and js_sign_event_verify", async () => {
    const client = await bunker();
    await expect(client.ping()).resolves.toBeUndefined();
    const steps: { id: string; step: string }[] = [];
    intercept = (_device, post) => {
      steps.push({ id: post.id, step: stepOf(post.body) ?? post.action });
      return post.send();
    };
    try {
      await signedMessage(client, userKey);
    } finally {
      intercept = forwardJob;
    }
    // The legacy claim path (API 1): claim, then the steps to A's signature, then complete; no shared defer.
    const signing = required(steps.find(({ step }) => step === "sign_user_event")).id;
    const path = steps.filter(({ id }) => id === signing).map(({ step }) => step);
    expect(path[0]).toBe("claim");
    expect(path.at(-1)).toBe("complete");
    expect(path.filter((step) => step === "sign_user_event")).toHaveLength(1);
    expect(path).not.toContain("defer");
    await client.close();
  });

  test("js_nip04_round_trip and js_nip04_uniform_error", async () => {
    const client = await bunker();
    const peer = generateSecretKey();
    const peerPublic = getPublicKey(peer);
    const encrypted = await client.nip04Encrypt(peerPublic, "端末→相手");
    expect(nip04.decrypt(peer, userKey, encrypted)).toBe("端末→相手");
    expect(await client.nip04Decrypt(peerPublic, nip04.encrypt(peer, userKey, "相手→端末"))).toBe(
      "相手→端末",
    );
    const singleBlock = nip04.encrypt(peer, userKey, "x");
    for (const invalid of [
      "invalid",
      "AAAA?iv=AAAA",
      withChangedIv(singleBlock, 15, 0x0f),
      withChangedIv(singleBlock, 0, 0x78 ^ 0xff),
    ]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- exercise the same NIP-46 session
      await expect(client.nip04Decrypt(peerPublic, invalid)).rejects.toThrow(/^nip04_failed$/u);
    }
    await client.close();
  });

  test("js_nip44_round_trip", async () => {
    const client = await bunker();
    const peer = generateSecretKey();
    const peerPublic = getPublicKey(peer);
    const key = nip44.utils.getConversationKey(peer, userKey);
    expect(nip44.decrypt(await client.nip44Encrypt(peerPublic, "端末→相手"), key)).toBe(
      "端末→相手",
    );
    expect(await client.nip44Decrypt(peerPublic, nip44.encrypt("相手→端末", key))).toBe(
      "相手→端末",
    );
    await client.close();
  });

  test("js_switch_relays_success and js_switch_relays_failure", async () => {
    const client = await bunker();
    const issued = [...client.bp.relays];
    try {
      candidates = [`${fixture.external}-unavailable`];
      expect(await client.sendRequest("switch_relays", [])).toBe("null");
      expect(await client.switchRelays()).toBe(false);
      await client.ping();
      expect(client.bp.relays).toEqual(issued);
      candidates = [fixture.external, "ws://127.0.0.1:1/relay"];
      expect(await client.switchRelays()).toBe(true);
      expect(client.bp.relays).toEqual([fixture.external]);
      await client.ping();
      candidates = ["ws://127.0.0.1:1/relay"];
      expect(await client.sendRequest("switch_relays", [])).toBe("null");
      await client.ping();
    } finally {
      candidates = [];
      await client.close();
    }
  }, 45_000);

  test("js_logout_denies_next_signature and secret_collision_does_not_republish", async () => {
    const key = generateSecretKey();
    const url = await primary.createBunkerUri();
    const client = await bunker(key, url);
    const pointer = await bunkerPointer(url);
    const duplicate = BunkerSigner.fromBunker(generateSecretKey(), pointer, {
      pool,
      timeout: WAIT,
    });
    await expect(duplicate.connect()).rejects.toThrow("secret_used");
    await duplicate.close();
    await client.logout();
    const loggedOut = BunkerSigner.fromBunker(key, pointer, { pool, timeout: WAIT });
    await expect(loggedOut.connect()).rejects.toThrow("secret_used");
    await expect(loggedOut.signEvent(draft())).rejects.toThrow("not_connected");
    await loggedOut.close();
    const noSecret = { ...pointer, secret: null };
    const disconnected = BunkerSigner.fromBunker(key, noSecret, { pool, timeout: WAIT });
    const unknown = BunkerSigner.fromBunker(generateSecretKey(), noSecret, { pool, timeout: WAIT });
    try {
      await expect(disconnected.connect()).rejects.toThrow("secret_required");
      await expect(unknown.connect()).rejects.toThrow("secret_required");
    } finally {
      await Promise.all([disconnected.close(), unknown.close()]);
    }
  });

  test("nostr-tools switches relay immediately after nostrconnect and accepts a client connect", async () => {
    const secret = generateSecretKey();
    const old = fixture.outbound;
    const prior = old.subscriptions();
    const uri = createNostrConnectURI({
      clientPubkey: getPublicKey(secret),
      relays: [old.url],
      secret: opId(),
    });
    const readyPool = new ReadyPool();
    const waiting = BunkerSigner.fromURI(
      secret,
      uri,
      {
        pool: readyPool,
        timeout: WAIT,
      },
      WAIT,
    );
    void waiting.catch(() => {});
    candidates = [fixture.switched];
    try {
      await readyPool.ready.promise;
      expect((await primary.connectOutbound(uri, permissions)).kind).toBe("completed");
      const client = await waiting;
      try {
        expect(client.bp.pubkey).toBe(signerKey);
        await expect.poll(() => client.bp.relays, { timeout: 10_000 }).toEqual([fixture.switched]);
        await expect
          .poll(() => readyPool.synced.has(fixture.switched), { timeout: 5_000 })
          .toBe(true);
        // Client and server each received EOSE on the old relay. Once the
        // client leaves, the server must also release its superseded watch.
        expect(old.subscriptions()).toBeGreaterThanOrEqual(prior + 2);
        readyPool.close([old.url]);
        await expect.poll(old.connections, { timeout: 5_000 }).toBe(0);
        expect(await client.getPublicKey()).toBe(userKey);
        expect(await client.sendRequest("connect", [signerKey])).toBe("ack");
      } finally {
        await client.close();
      }
    } finally {
      candidates = [];
      readyPool.destroy();
    }
  }, 20_000);

  test.each([
    ["rust_bunker_connect and rust_get_public_key", "connect"],
    [
      "rust-nostr reconnects after recreating the client with and without its spent secret",
      "reconnect",
    ],
    ["rust_ping", "ping"],
    ["rust_sign_event_verify", "sign"],
    ["rust_nip04_round_trip and rust_nip04_uniform_error", "nip04"],
    ["rust_nip44_round_trip", "nip44"],
    ["rust_switch_relays_success", "switch-success"],
    ["rust_switch_relays_failure", "switch-failure"],
    ["rust_logout_denies_next_signature", "logout"],
  ])(
    "%s",
    async (_label, scenario) => {
      candidates = relayCandidatesFor(scenario, fixture.external);
      const run = rustClient(
        scenario,
        await primary.createBunkerUri(),
        userKey,
        fixture.caFile,
        fixture.external,
      );
      try {
        expect(await run.done).toBe(true);
      } finally {
        run.child.kill();
        candidates = [];
      }
    },
    20_000,
  );

  test("rust-nostr switches relay immediately after nostrconnect and reconnects on the returned relay", async () => {
    const old = fixture.outbound;
    const prior = old.subscriptions();
    candidates = [fixture.switched];
    const run = rustClient("outbound", old.url, userKey, fixture.caFile, fixture.switched);
    void run.done.catch(() => {});
    try {
      const line = await run.firstLine;
      await expect.poll(old.subscriptions, { timeout: 5_000 }).toBeGreaterThan(prior);
      expect((await primary.connectOutbound(line, permissions)).kind).toBe("completed");
      expect(await run.done).toBe(true);
      expect(old.subscriptions()).toBeGreaterThanOrEqual(prior + 2);
      await expect.poll(old.connections, { timeout: 5_000 }).toBe(0);
    } finally {
      run.child.kill();
      candidates = [];
    }
  }, 20_000);

  test("approval_resumes_pending_request", async () => {
    const pending = Promise.withResolvers<Approval>();
    const asked = Promise.withResolvers<string>();
    const renewed = Promise.withResolvers<number>();
    intercept = async (_device, post) => {
      const reply = await post.send();
      if (stepOf(post.body) === "renew_lease") renewed.resolve(reply.status);
      return reply;
    };
    allow = (notice) => {
      asked.resolve(notice.jobId);
      return pending.promise;
    };
    const connected = bunker();
    void connected.catch(() => {});
    try {
      expect(await asked.promise).toMatch(/^[0-9a-f]{64}$/u);
      expect(await renewed.promise).toBe(200);
      pending.resolve({ kind: "allow", permissions });
      await (await connected).close();
    } finally {
      pending.resolve({ kind: "deny" });
      allow = approveAll;
      intercept = forwardJob;
    }
  });

  test("handoff_after_decision", async () => {
    await ensureBackup();
    route = primaryOnly;
    const client = await bunker();
    const stopped = Promise.withResolvers<string>();
    let signAttemptsOnBackup = 0;
    intercept = async (device, post) => {
      if (stepOf(post.body) === "sign_user_event") {
        if (device === 1) throw new Error("Device stopped after the decision append");
        signAttemptsOnBackup += 1;
      }
      const response = await post.send();
      if (post.action === "release") stopped.resolve(post.id);
      return response;
    };
    try {
      const signed = signedMessage(client, userKey);
      void signed.catch(() => {});
      const jobId = await stopped.promise;
      const job = required(arrivals.find(({ job_id }) => job_id === jobId));
      expect((await backup.handlePush(job)).kind).toBe("completed");
      await signed;
      expect(signAttemptsOnBackup).toBe(1);
    } finally {
      intercept = forwardJob;
      route = deliver;
      await client.close();
    }
  });

  test.each(["block", "logout", "revoke"] as const)(
    "a handoff after %s answers with an error without A signing or ECDH",
    async (restriction) => {
      await ensureBackup();
      route = primaryOnly;
      const key = generateSecretKey();
      const client = await bunker(key);
      const stopped = Promise.withResolvers<string[]>();
      const stopping = new Set<string>();
      const released = new Set<string>();
      const backupSteps: string[] = [];
      intercept = async (device, post) => {
        const step = stepOf(post.body);
        if (step === "sign_user_event" || step === "ecdh_partial") {
          if (device === 1) {
            stopping.add(post.id);
            throw new Error("Device stopped after the decision append");
          }
          backupSteps.push(step);
        }
        const response = await post.send();
        if (device === 1 && post.action === "release" && response.ok && stopping.has(post.id)) {
          released.add(post.id);
          if (released.size === 2) stopped.resolve([...released]);
        }
        return response;
      };
      try {
        const signing: Promise<unknown> = client
          .signEvent(draft())
          .catch((error: unknown) => error);
        const encrypting: Promise<unknown> = client
          .nip44Encrypt(getPublicKey(generateSecretKey()), "inherit after narrowing")
          .catch((error: unknown) => error);
        const jobs = (await stopped.promise).map((id) =>
          required(arrivals.find(({ job_id }) => job_id === id)),
        );
        await append(d2.log, {
          kind: "restrict",
          client: getPublicKey(key),
          effect: { kind: restriction },
          operationId: opId(),
        });
        await Promise.all(
          jobs.map(async (job) => {
            expect((await backup.handlePush(job)).kind).toBe("completed");
          }),
        );
        expect(await signing).toEqual(new Error("permissions_changed"));
        expect(await encrypting).toEqual(new Error("permissions_changed"));
        expect(backupSteps).toEqual([]);
      } finally {
        intercept = forwardJob;
        route = deliver;
        await client.close();
      }
    },
  );

  test("provisional_connect_cannot_authorize and logout_applies_before_ack", async () => {
    await ensureBackup();
    route = primaryOnly;
    const client = await bunkerSession(generateSecretKey());
    const connecting = pausedComplete();
    const logout = pausedComplete();
    try {
      intercept = connecting.intercept;
      const connected = client.connect();
      void connected.catch(() => {});
      await connecting.paused;
      // The server wakes no device for the next request yet. One that works on it all the same refuses it.
      const published = vi.spyOn(pool, "publish");
      const early = client.signEvent(draft());
      void early.catch(() => {});
      const job = jobOf(d1.account, required(published.mock.lastCall)[1].id);
      published.mockRestore();
      const outcome = () =>
        fixture.server.signed(d1.key).request<JobOutcome>("GET", `/v1/jobs/${job}/outcome`);
      await expect.poll(async () => (await outcome()).state).toBe("open");
      const deadline = fixture.server.signed().now() + 60;
      await backup.handlePush({ type: "job", job_id: job, account_id: d1.account, deadline });
      await expect(early).rejects.toThrow("not_connected");
      expect(arrivals.map((push) => push.job_id)).not.toContain(job);
      connecting.resume();
      await connected;
      await signedMessage(client, userKey);

      route = primaryOnly;
      intercept = logout.intercept;
      const ended = client.sendRequest("logout", []);
      void ended.catch(() => {});
      await logout.paused;
      route = backupOnly;
      await expect(client.signEvent(draft())).rejects.toThrow("not_connected");
      logout.resume();
      await expect(ended).resolves.toBe("ack");
    } finally {
      connecting.resume();
      logout.resume();
      intercept = forwardJob;
      route = deliver;
      await client.close();
    }
  });

  test("legacy reconnect completion racing a logged logout cannot restore grants", async () => {
    const key = generateSecretKey();
    const client = await bunker(key);
    const reconnect = pausedComplete();
    try {
      route = primaryOnly;
      intercept = reconnect.intercept;
      const reply = client.sendRequest("connect", [signerKey]);
      void reply.catch(() => {});
      const id = await reconnect.paused;
      const clientKey = getPublicKey(key);
      await append(d1.log, {
        kind: "restrict",
        client: clientKey,
        effect: { kind: "logout" },
        operationId: opId(),
      });
      reconnect.resume();
      await expect(reply).resolves.toBe("ack");
      const outcome = await fixture.server
        .signed(d1.key)
        .request<JobOutcome>("GET", `/v1/jobs/${id}/outcome`);
      expect(outcome).toMatchObject({ state: "completed", session_applied: true });
      expect((await current(d1.log)).clients.get(clientKey)?.connected).toBe(false);
      await expect(client.signEvent(draft())).rejects.toThrow("not_connected");
    } finally {
      reconnect.resume();
      intercept = forwardJob;
      route = deliver;
      await client.close();
    }
  });

  test("republish_after_complete and republish_rejects_different_client", async () => {
    await ensureBackup();
    route = ignore;
    const key = generateSecretKey();
    const request = { id: opId(), method: "logout", params: [] };
    const first = await incomingJob(key, request);
    const firstResult = await primary.handlePush(first);
    expect(firstResult.kind).toBe("completed");
    const event = required("eventId" in firstResult ? firstResult.eventId : undefined);
    try {
      const duplicate = await incomingJob(key, request);
      expect(await backup.handlePush(duplicate)).toEqual({ kind: "republished", eventId: event });
      const unrelated = await incomingJob(generateSecretKey(), request);
      const api = fixture.server.signed(d1.key);
      const {
        lease: { lease_id, fence },
      } = await api.request<JobClaim>("POST", `/v1/jobs/${unrelated.job_id}/claim`, {});
      await expect(
        api.request("POST", `/v1/jobs/${unrelated.job_id}/steps`, {
          step: "republish",
          lease: { lease_id, fence },
          response_event_id: event,
        }),
      ).rejects.toMatchObject({ code: "bad_request" });
      await api.request("POST", `/v1/jobs/${unrelated.job_id}/release`, {
        lease: { lease_id, fence },
      });
    } finally {
      route = deliver;
    }
  });

  test("reuse_signature_after_deadline", async () => {
    await ensureBackup();
    route = primaryOnly;
    const key = generateSecretKey();
    const client = await bunker(key);
    await client.close();
    route = ignore;
    let signatureSteps = 0;
    intercept = (device, post) => {
      if (stepOf(post.body) === "sign_user_event") signatureSteps += 1;
      if (device === 1 && post.action === "complete") throw new Error("Stopped after A was signed");
      return post.send();
    };
    const request = { id: opId(), method: "sign_event", params: [JSON.stringify(draft())] };
    try {
      const old = await incomingJob(key, request);
      expect(await primary.handlePush(old)).toEqual({ kind: "released" });
      const outcome = () =>
        fixture.server.signed(d2.key).request<JobOutcome>("GET", `/v1/jobs/${old.job_id}/outcome`);
      expect((await outcome()).user_signature).toBeDefined();
      await expect
        .poll(outcome, { timeout: 125_000, interval: 1000 })
        .toMatchObject({ state: "closed" });
      const replacement = await incomingJob(key, request);
      expect((await backup.handlePush(replacement)).kind).toBe("completed");
      expect(signatureSteps).toBe(1);
    } finally {
      intercept = forwardJob;
      route = deliver;
    }
  }, 155_000);

  test("tampered_log_is_rejected before a stale device signs", async () => {
    await ensureBackup();
    route = primaryOnly;
    try {
      const key = generateSecretKey();
      const clientKey = getPublicKey(key);
      const client = await bunker(key);
      await client.close();
      // The relay response can reach the client before the signer confirms the log entry.
      await expect
        .poll(async () => (await current(d2.log)).clients.get(clientKey)?.connected, {
          timeout: 6_000,
        })
        .toBe(true);
      route = ignore;
      const written = await append(d1.log, {
        kind: "restrict",
        client: clientKey,
        effect: { kind: "revoke" },
        operationId: opId(),
      });
      const log = d2.reopen(corruptSync(written.seq));
      const tampered = new Signer({
        api: fixture.server.signed(d2.key),
        accountId: d1.account,
        userKey,
        signerKey,
        wasm: fixture.wasm,
        db: d2.db,
        log,
      });
      const job = await incomingJob(key, {
        id: opId(),
        method: "sign_event",
        params: [JSON.stringify(draft())],
      });
      expect(await tampered.handlePush(job)).toEqual({ kind: "released" });
      const outcome = await fixture.server
        .signed(d1.key)
        .request<JobOutcome>("GET", `/v1/jobs/${job.job_id}/outcome`);
      expect(outcome.user_signature).toBeUndefined();
      expect(outcome.response_event_id).toBeUndefined();
      expect(await log.catchUp(written.seq)).toMatchObject({
        result: "unavailable",
        reason: "verification",
      });
      expect((await d2.log.catchUp(written.seq)).result).toBe("current");
    } finally {
      route = deliver;
    }
  });

  test("two_devices_claim_once, permission_revocation_applies_on_other_device, revoked_device_cannot_claim_or_read_generation", async () => {
    await ensureBackup();
    const c = generateSecretKey();
    const client = await bunker(c);
    const signingJob = Promise.withResolvers<string>();
    intercept = (_device, post) => {
      if (stepOf(post.body) === "sign_user_event") signingJob.resolve(post.id);
      return post.send();
    };
    try {
      await signedMessage(client, userKey);
      const jobId = await signingJob.promise;
      await expect
        .poll(() => {
          const jobs = notify.filter(
            ({ message }) => message.type === "job" && message.job_id === jobId,
          );
          return jobs.map(({ result }) => result.kind).toSorted();
        })
        .toEqual(["completed", "ignored"]);
      const { seq } = await append(d1.log, {
        kind: "restrict",
        client: getPublicKey(c),
        effect: { kind: "revoke" },
        operationId: opId(),
      });
      route = backupOnly;
      await expect(client.signEvent(draft())).rejects.toThrow("method_not_permitted");
      await expect
        .poll(
          () =>
            notify.some(
              ({ device, message, result }) =>
                device === 2 &&
                message.type === "sync" &&
                message.head === seq &&
                result.kind === "handled",
            ),
          { timeout: 6_000 },
        )
        .toBe(true);
      // End background delivery before revoking the backup. The assertions below
      // use its old credentials explicitly to check what the server refuses.
      await disconnectBackupPush();
      const secondApi = fixture.server.signed(d2.key);
      await revokeDevice(fixture.server.signed(d1.key), d2.key.publicKey);
      await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
      expect((await d2.log.catchUp()).result).toBe("unavailable");
      route = ignore;
      const freshJob = await incomingJob(c, { id: opId(), method: "ping", params: [] });
      await expect(
        secondApi.request("POST", `/v1/jobs/${freshJob.job_id}/claim`, {}),
      ).rejects.toMatchObject({
        code: "forbidden",
      });
      expect(await backup.handlePush(freshJob)).toEqual({ kind: "ignored" });
      expect((await primary.handlePush(freshJob)).kind).toBe("completed");
      await expect(secondApi.request("GET", "/v1/sync/records/after/0")).rejects.toMatchObject({
        code: "forbidden",
        status: 403,
      });
      await expect(secondApi.request("GET", "/v1/sync/keys/self")).rejects.toMatchObject({
        code: "forbidden",
      });
    } finally {
      intercept = forwardJob;
      route = deliver;
      await client.close();
    }
    expect(fixture.push.errors).toEqual([]);
  }, 25_000);

  test("I3b-2t (5.1.1): with the server row still known, a block in the permission log stops every newly decided signature; a job decided before the block may finish (known limitation, observed)", async () => {
    const c = generateSecretKey();
    const clientKey = getPublicKey(c);
    const client = await bunker(c);
    const signSteps: string[] = [];
    let blockedAt: number | undefined;
    intercept = async (_device, post) => {
      if (stepOf(post.body) !== "sign_user_event") return post.send();
      signSteps.push(post.id);
      // 版 1 の既知の制限: block の前に許可を決め、リースの有効なあいだに実行を続けるジョブ。署名の直前に、ログで block を確定する。
      if (blockedAt === undefined) {
        ({ seq: blockedAt } = await append(d1.log, {
          kind: "restrict",
          client: clientKey,
          effect: { kind: "block" },
          operationId: opId(),
        }));
      }
      return post.send();
    };
    try {
      const inflight = await client.signEvent(draft()).then(
        () => "completed",
        (error: unknown) => (error instanceof Error ? error.message : "failed"),
      );
      // 試験の成立: block は、許可を決めたジョブが A の署名の段階に入ったあとで、ログに確定した。
      expect(blockedAt).toBeDefined();
      expect(signSteps).toHaveLength(1);
      // 完了したかを記録する（失敗にしない）。block の前に決めた許可は、ログを読み直さない（inherited: false）。
      process.stdout.write(
        `I3b-2t known limitation (API 1): in-flight job after a logged block: ${inflight}\n`,
      );
      // サーバの受付の行は known のまま（ログの block は、サーバの行を変えない）。
      const { sessions } = await fixture.server
        .signed(d1.key)
        .request<ClientSessionList>("GET", "/v1/sessions");
      expect(sessions.find((row) => row.client_key === clientKey)?.state).toBe("known");
      // block のあとに新しく判断するジョブは、ログのスナップショットで拒否し、A の署名に至らない。
      const before = signSteps.length;
      await expect(client.signEvent(draft())).rejects.toThrow("blocked");
      expect(signSteps).toHaveLength(before);
    } finally {
      intercept = forwardJob;
      await client.close();
    }
  });

  test("unsupported methods are answered after a verified decision", async () => {
    const client = await bunker();
    await expect(client.sendRequest("unsupported_method", [])).rejects.toThrow("unsupported");
    await client.close();
  });

  test("a kit-recovered browser signs an existing client's request with its new B pair", async () => {
    const { server, wasm, push } = fixture;
    const original = await owner(server, 1);
    const originalApi = server.signed(original.key);
    let client: BunkerSigner | undefined;
    try {
      const { user_key: user, signer_key: signer } = await devices(originalApi);
      await rotate(original.log, await rotationVersion(original.log, original.key.publicKey));
      const initial = new Signer({
        api: originalApi,
        accountId: original.account,
        userKey: user,
        signerKey: signer,
        db: original.db,
        wasm,
        log: original.log,
        approve: approveAll,
      });
      await push.subscribe(originalApi, pushTo(initial));
      // Wait for the server's signer watch refresh after enrollment.
      await delay(1100);
      const pointer = await bunkerPointer(await initial.createBunkerUri());
      client = BunkerSigner.fromBunker(generateSecretKey(), pointer, { pool, timeout: WAIT });
      await client.connect();
      await originalApi.request("DELETE", "/v1/devices/self/push");

      const saved = await createKit(server, original);
      try {
        const {
          completed,
          web,
          id,
          browser,
          wasm: recoveryWasm,
        } = await recover(server, saved.file);
        try {
          expect(completed).toBe(true);
          const key = await openCurrentDevice(wasm, web);
          try {
            const claimedPairs: string[] = [];
            const api = server.signed(key, observeClaimPairs(claimedPairs));
            const identity = required(await loadPairingIdentity(web, api.origin, id));
            const roster = await devices(api);
            const newPair = signerPair(roster, id);
            expect(newPair).toBe(identity.signer.pairId);
            expect([
              signerPair(roster, original.key.publicKey),
              signerPair(roster, saved.key),
            ]).not.toContain(newPair);
            expect(roster.signer_key).toBe(signer);
            expect(rosterDevice(roster, saved.key)?.state).toBe("revoked");
            const log = openPermissionLog({
              wasm: recoveryWasm,
              api,
              db: web,
              key,
              accountId: identity.accountId,
              anchor: identity.anchor,
            });
            const recovered = new Signer({
              api,
              accountId: identity.accountId,
              userKey: user,
              signerKey: signer,
              db: web,
              wasm,
              log,
            });
            await push.subscribe(api, pushTo(recovered));

            await signedMessage(client, user);
            expect(claimedPairs).toEqual([newPair]);
          } finally {
            key.free();
          }
        } finally {
          browser.free();
          web.close();
        }
      } finally {
        saved.file.fill(0);
      }
    } finally {
      await client?.close();
      dispose(original);
    }
  });
});

describe.skipIf(!e2eEnabled)("development Relay CA", () => {
  test("the default trust does not accept the fixture CA even for an allowlisted loopback", async () => {
    const fixture = await launchSignerFixture(false, "legacy");
    const d1 = await owner(fixture.server, 0);
    try {
      const api = fixture.server.signed(d1.key);
      const { user_key: userKey, signer_key: signerKey } = await devices(api);
      await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
      const signer = new Signer({
        api,
        accountId: d1.account,
        userKey,
        signerKey,
        db: d1.db,
        log: d1.log,
        wasm: fixture.wasm,
      });
      const uri = createNostrConnectURI({
        clientPubkey: getPublicKey(generateSecretKey()),
        relays: [fixture.external],
        secret: opId(),
      });
      expect(await signer.connectOutbound(uri, permissions)).toEqual({ kind: "released" });
    } finally {
      dispose(d1);
      await fixture.server.close();
    }
  }, 30_000);
});

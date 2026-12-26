// oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function -- C2 cases share one live shared server, two devices and two real clients
// oxlint-disable vitest/no-conditional-in-test, vitest/no-conditional-expect -- fault injection selects a device and HTTP step; each parametrized decision has its own answer
/*
 * I6 3a: C2 with I6 shared (server `shared`, Web/SW API 2) over the embedded relay (docs/i6-shared-switch.md §6.1).
 * Each case maps to a #77 case of `signer-e2e.test.ts` (legacy, API 1) or to an added row of §6.1. Every job
 * runs through the real SharedWorker, and approvals go through the shared mailbox and `approval_choice`.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { BunkerSigner, createNostrConnectURI, parseBunkerInput } from "nostr-tools/nip46";
import { SimplePool, type SubscribeManyParams } from "nostr-tools/pool";
import type { NostrEvent } from "nostr-tools/core";
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { bytesToHex } from "nostr-tools/utils";
import * as nip04 from "nostr-tools/nip04";
import { v2 as nip44 } from "nostr-tools/nip44";

import {
  currentSyncRules,
  type ClientSessionList,
  type EpochPart,
  type JobClaim,
  type JobOutcome,
  type SyncRecords,
  type SyncKeyWraps,
} from "../../api-types/src/index.ts";
import { requestUrl } from "../../../apps/web/src/lib/account/integration-support.ts";
import {
  devices,
  openCurrentDevice,
  revokeDevice,
} from "../../../apps/web/src/lib/account/index.ts";
import { jobProtocol } from "../../../apps/web/src/lib/api/protocol.ts";
import { ApiClient, opId } from "../../../apps/web/src/lib/api/index.ts";
import { isRecord } from "../../../apps/web/src/lib/api/error.ts";
import { Signer } from "../../../apps/web/src/lib/signer/index.ts";
import { Jobs } from "../../../apps/web/src/lib/signer/jobs.ts";
import type { SharedSelection } from "../../../apps/web/src/lib/signer/shared-proposal.ts";
import {
  defaultTemplate,
  expandTemplate,
  templates,
  type PermissionTemplate,
} from "../../../apps/web/src/lib/signer/templates.ts";
import {
  fenceJob,
  loadPairingIdentity,
  observeCurrentDevice,
  STORES,
} from "../../../apps/web/src/lib/storage/index.ts";
import {
  append,
  current,
  dispose,
  owner,
  pair,
  rotate,
  rotationVersion,
} from "../../../apps/web/src/lib/sync/integration-support.ts";
import { openPermissionLog } from "../../../apps/web/src/lib/sync/index.ts";
import type {
  AppendResult,
  LogRecord,
  PermissionSnapshot,
} from "../../../apps/web/src/lib/sync/types.ts";
import { decode } from "../../../apps/web/src/lib/sync/wire.ts";
import {
  createKit,
  device as rosterDevice,
  recover,
} from "../../../apps/web/src/lib/sync/recovery.integration-support.ts";
import { wasmForSync } from "../../../apps/web/src/lib/sync/signed-record-support.ts";
import { setDecryptAll } from "../../../apps/web/src/lib/ui/client-permissions.ts";
import { listClients } from "../../../apps/web/src/lib/ui/clients.ts";
import { stubStorage } from "../../../apps/web/src/lib/ui/flow-support.ts";
import { readNostrConnect } from "../../../apps/web/src/lib/ui/permissions.ts";
import type { Connection } from "../../../apps/web/src/lib/storage/connection.ts";
import {
  freshFactory,
  rawCommit,
  rawDb,
  rawGet,
  rawPut,
  tab,
} from "../../../apps/web/src/lib/storage/test-support.ts";
import { SharedLocks } from "../../../apps/web/src/lib/worker/handoff-e2e-locks.ts";
import { NotificationCleanup } from "../../../apps/web/src/lib/worker/notification-cleanup.ts";
import { parsePushMessage } from "../../../apps/web/src/lib/worker/payload.ts";
import {
  SharedMailbox,
  type SharedApprovalRow,
} from "../../../apps/web/src/lib/worker/shared-mailbox.ts";
import { SharedWorker } from "../../../apps/web/src/lib/worker/shared-worker.ts";
import { gatedFetch } from "../../../apps/web/src/lib/worker/transport.ts";
import { e2eEnabled, jobOf, launchSignerFixture, rustSession } from "./signer-fixture.ts";

const WAIT = 120_000;
const draft = (content = "signed via Rime shared") => ({
  kind: 1,
  created_at: Math.floor(Date.now() / 1000),
  content,
  tags: [],
});

function required<T>(value: T | null | undefined, what = "fixture value"): T {
  if (value === null || value === undefined) throw new Error(`Missing ${what}`);
  return value;
}

function stepOf(body: unknown): string | undefined {
  return isRecord(body) && typeof body["step"] === "string" ? body["step"] : undefined;
}

function withChangedIv(box: string, index: number, mask: number): string {
  const [ciphertext, encoded] = box.split("?iv=");
  const iv = Buffer.from(required(encoded), "base64");
  iv[index] = required(iv[index]) ^ mask;
  return `${required(ciphertext)}?iv=${iv.toString("base64")}`;
}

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

type Fixture = Awaited<ReturnType<typeof launchSignerFixture>>;
type Device = Awaited<ReturnType<typeof pair>>;
type JobPush = Extract<NonNullable<ReturnType<typeof parsePushMessage>>, { type: "job" }>;

interface JobPost {
  id: string;
  action: string;
  body: unknown;
  send(): Promise<Response>;
}
type Intercept = (device: number, post: JobPost) => Promise<Response>;
type Approver = (row: SharedApprovalRow, device: number) => SharedSelection | "hold";
type Route = (device: number, push: JobPush) => boolean;
/** The account a device signs for: its ID, A and B. */
interface Account {
  id: string;
  userKey: string;
  signerKey: string;
}

const forwardJob: Intercept = (_device, post) => post.send();
const stopDevice = () => Promise.reject(new Error("Device stopped after the decision append"));
/** The client's answer: the error text, or a marker when it succeeded. */
const answerOf = (work: Promise<unknown>) =>
  work.then(
    () => "answered without an error",
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );

/**
 * Holds the first `complete` of `device` for a job outside `earlier` until `resume()`. Jobs of earlier
 * cases can be delivered again (a requeue after a stopped lease) and must not be the one held.
 */
function pausedComplete(earlier: ReadonlySet<string>, device = 1) {
  const paused = Promise.withResolvers<string>();
  const wake = Promise.withResolvers<void>();
  const intercept: Intercept = async (index, post) => {
    if (index === device && post.action === "complete" && !earlier.has(post.id)) {
      paused.resolve(post.id);
      await wake.promise;
    }
    return post.send();
  };
  return { paused: paused.promise, resume: wake.resolve, intercept };
}
const approveOnce: Approver = () => ({ action: "once" });
/** Every request waits for a decision; `bunkerUri()` then gives the minimal scope (no sign kinds). */
const holdRequests: Approver = () => "hold";
const denyAll: Approver = () => ({ action: "deny" });
const askNothing: Approver = () => {
  throw new Error("An approval was requested");
};
const primaryOnly: Route = (device) => device === 1;
const everyDevice: Route = () => true;

/**
 * The pre-signed expiry response (shared-job.ts `defer`). The product value is the canonical one
 * (leader decision for I6 3a); architecture.md:960 and i6-shared-switch.md §6.1 now say the same.
 */
const EXPIRY_ERROR = "approval_deadline";

/** One NIP-46 response seen on a relay, decrypted with the test client's key. */
interface WireReply {
  relay: string;
  client: string;
  event: string;
  id?: unknown;
  result?: string;
  error?: unknown;
}

function notifier(origin: string, shown: (options: NotificationOptions) => void) {
  const journal = new Map<string, Response>();
  return new NotificationCleanup(
    {
      getNotifications: () => Promise.resolve([]),
      showNotification: (_title, options = {}) => {
        shown(options);
        return Promise.resolve();
      },
    },
    {
      has: () => Promise.resolve(journal.size > 0),
      open: () =>
        Promise.resolve({
          keys: () => Promise.resolve([...journal.keys()].map((url) => new Request(url))),
          match: (url) => Promise.resolve(journal.get(url)?.clone()),
          put: (url, response) => {
            journal.set(url, response.clone());
            return Promise.resolve();
          },
          delete: (url) => Promise.resolve(journal.delete(url)),
        }),
    },
    origin,
  );
}

async function timed<T>(work: Promise<T>): Promise<{ answer: T; ms: number }> {
  const start = Date.now();
  const answer = await work;
  return { answer, ms: Date.now() - start };
}

/** Every signature share sent for one claim, so that a claim is seen to give at most one for each nonce. */
function sharesByClaim() {
  const shares = new Map<string, Set<string>>();
  return {
    shares,
    note: ({ id, action, body }: JobPost) => {
      if (!isRecord(body) || body["signature_share"] === undefined) return;
      const nonce = action === "complete" || body["step"] === "defer" ? "response" : "user";
      const key = JSON.stringify([id, body["lease"], nonce]);
      const sent = shares.get(key) ?? new Set();
      shares.set(
        key,
        sent.add(JSON.stringify([body["device_commitment"], body["signature_share"]])),
      );
    },
  };
}

/** The same device on a second storage server of iOS, at its worst: neither side ever sees a write of the other. */
async function secondStorage(from: Connection): Promise<Connection> {
  const source = await rawDb(from);
  const copy = tab(freshFactory());
  const stores = [...source.objectStoreNames];
  const rows: [string, IDBValidKey, unknown][] = [];
  await new Promise<void>((resolve, reject) => {
    const tx = source.transaction(stores);
    tx.addEventListener("complete", () => {
      resolve();
    });
    tx.addEventListener("abort", () => {
      reject(tx.error ?? new Error("The device storage could not be read"));
    });
    for (const store of stores) {
      const request = tx.objectStore(store).openCursor();
      request.addEventListener("success", () => {
        const cursor = request.result;
        if (cursor === null) return;
        rows.push([store, cursor.primaryKey, cursor.value]);
        cursor.continue();
      });
    }
  });
  await rawCommit(copy, stores, (tx) => {
    for (const [name, key, value] of rows) {
      const store = tx.objectStore(name);
      // A store with its key inside the value takes no other key.
      if (store.keyPath === null) store.put(value, key);
      else store.put(value);
    }
  });
  return copy;
}

const secretOf = (uri: string) => required(new URL(uri).searchParams.get("secret"));

describe.skipIf(!e2eEnabled)("I6 shared C2: NIP-46 over the embedded relay (API 2)", () => {
  let fixture: Fixture;
  let d1: Awaited<ReturnType<typeof owner>>;
  let d2: Device | undefined;
  let userKey: string;
  let signerKey: string;
  let accountId: string;
  let page: Signer;
  let candidates: string[] = [];
  let intercept = forwardJob;
  let approver = approveOnce;
  let route = primaryOnly;
  /** A job that the server never made, answered as one that ended without a result. */
  let failedJob: string | undefined;
  let syncFault: ((device: number, page: SyncRecords) => void) | undefined;
  let beforeAppend: ((device: number) => Promise<void>) | undefined;
  /** The server has already answered a read of the log. The device gets the answer after this. */
  let afterRead: ((device: number) => Promise<void>) | undefined;
  const trusted = getCACertificates("default");
  const pool = new SimplePool({ enablePing: false });
  // Each ticket makes an address, and so a connection, of its own. An unused one must not count for the next tests.
  pool.idleTimeout = 500;
  const units = new Map<
    number,
    {
      device: Device;
      account: Account;
      worker: SharedWorker;
      mailbox: SharedMailbox;
      disconnect: () => Promise<void>;
    }
  >();
  const arrivals: { device: number; push: JobPush }[] = [];
  const posts: { device: number; id: string; action: string; step?: string; status?: number }[] =
    [];
  /** What each device asked of the log and of its jobs, in order. `refused`: another record or head was first. */
  const trail: { device: number; at: string; refused?: boolean }[] = [];
  let caseStart = 0;
  /** The calls of the devices in this case that the server refused, or did not answer (0). A failed case prints them. */
  const refusals: {
    device: number;
    path: string;
    status: number;
    body: unknown;
    ms: number;
    took: number;
  }[] = [];
  const issues: { device: number; where: string; error: unknown }[] = [];
  const approvals: { device: number; job: string; method: string; choice: string }[] = [];
  const notices: { device: number; tag: string; body: string }[] = [];
  const decided = new Set<string>();
  const clientKeys = new Map<string, Uint8Array>();
  const wire: WireReply[] = [];
  const authUrls: string[] = [];
  const rustLogs: { name: string; output: string[] }[] = [];
  const monitors: { close(): void }[] = [];
  const cleanups: (() => void)[] = [];

  function clientKey(): Uint8Array {
    const key = generateSecretKey();
    clientKeys.set(getPublicKey(key), key);
    return key;
  }

  function monitor(relay: string) {
    const signer = signerKey;
    monitors.push(
      pool.subscribeMany(
        [relay],
        { kinds: [24133], authors: [signer] },
        {
          onevent(event) {
            const client = event.tags.find(([name]) => name === "p")?.[1] ?? "";
            const key = clientKeys.get(client);
            const reply: WireReply = { relay, client, event: event.id };
            if (key !== undefined) {
              const message: unknown = JSON.parse(
                nip44.decrypt(event.content, nip44.utils.getConversationKey(key, signer)),
              );
              if (isRecord(message)) {
                reply.id = message["id"];
                if (typeof message["result"] === "string") reply.result = message["result"];
                if (message["error"] !== undefined) reply.error = message["error"];
              }
            }
            wire.push(reply);
          },
        },
      ),
    );
  }

  function repliesTo(key: Uint8Array): WireReply[] {
    const client = getPublicKey(key);
    return wire.filter((reply) => reply.client === client);
  }

  function transportFor(index: number): typeof fetch {
    return async (input, init) => {
      const send = () => fetch(input, init);
      const path = new URL(requestUrl(input)).pathname;
      if (path.startsWith("/v1/sync/records/after/")) trail.push({ device: index, at: "read" });
      if (afterRead !== undefined && path.startsWith("/v1/sync/records/after/")) {
        const reply = await send();
        await afterRead(index);
        return reply;
      }
      if (syncFault !== undefined && path.startsWith("/v1/sync/records/after/")) {
        const reply = await send();
        if (!reply.ok) return reply;
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- genuine server response
        const records: SyncRecords = await reply.json();
        syncFault(index, records);
        return Response.json(records);
      }
      if (path === "/v1/sync/records") {
        const entry: (typeof trail)[number] = { device: index, at: "append" };
        trail.push(entry);
        await beforeAppend?.(index);
        const reply = await send();
        const result: unknown = await reply.clone().json();
        entry.refused = !isRecord(result) || result["result"] !== "appended";
        return reply;
      }
      const match = /^\/v1\/jobs\/([0-9a-f]{64})\/(\w+)$/u.exec(path);
      if (failedJob !== undefined && match?.[1] === failedJob && match[2] === "outcome")
        return Response.json({ job_id: failedJob, state: "closed", session_applied: false });
      const bytes = init?.body;
      if (match?.[1] === undefined || match[2] === undefined || !(bytes instanceof Uint8Array))
        return send();
      const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
      const entry: (typeof posts)[number] = { device: index, id: match[1], action: match[2] };
      const step = stepOf(body);
      if (step !== undefined) entry.step = step;
      posts.push(entry);
      const passed: (typeof trail)[number] = { device: index, at: step ?? match[2] };
      trail.push(passed);
      // The client wipes its buffer once it stops waiting. Bytes that are already on their way stay as they are.
      const sent = { ...init, body: bytes.slice() };
      const reply = await intercept(index, {
        id: match[1],
        action: match[2],
        body,
        send: () => fetch(input, sent),
      });
      entry.status = reply.status;
      passed.refused = reply.status === 409;
      return reply;
    };
  }

  function keepRefusals(device: number, transport: typeof fetch): typeof fetch {
    return async (input, init) => {
      const { pathname: path } = new URL(requestUrl(input));
      const began = performance.now();
      const keep = (status: number, body: unknown) => {
        const ms = Math.round(began - caseStart);
        const took = Math.round(performance.now() - began);
        refusals.push({ device, path, status, body, ms, took });
      };
      try {
        const reply = await transport(input, init);
        if (!reply.ok)
          keep(
            reply.status,
            await reply
              .clone()
              .json()
              .catch(() => null),
          );
        return reply;
      } catch (error) {
        keep(0, String(error));
        throw error;
      }
    };
  }

  function makeWorker(index: number, device: Device, account: Account): SharedWorker {
    return new SharedWorker({
      db: device.db,
      origin: fixture.server.publicOrigin,
      locks: new SharedLocks(),
      notifier: notifier(fixture.server.publicOrigin, ({ tag = "", body = "" }) => {
        notices.push({ device: index, tag, body });
      }),
      syncClock: () => Promise.resolve(true),
      changed: () => Promise.resolve(),
      report: (where, error) => {
        issues.push({ device: index, where, error });
      },
      open: async (signal, releaseSignal, release, writer) => {
        const ref = await observeCurrentDevice(
          device.db,
          fixture.server.publicOrigin,
          { key: device.key.publicKey, account: account.id },
          signal,
        );
        if (
          ref === undefined ||
          (writer !== undefined && !(await fenceJob(device.db, writer, ref, signal)))
        )
          return null;
        const api = fixture.server.signed(
          device.key,
          gatedFetch(signal, releaseSignal, keepRefusals(index, transportFor(index)), release),
        );
        const log = openPermissionLog({
          wasm: await wasmForSync(),
          api,
          db: device.db,
          accountId: account.id,
          signerKey: account.signerKey,
          key: device.key,
          anchor: device.anchor,
          signal,
          current: ref,
          ...(writer === undefined ? {} : { jobWriter: writer }),
        });
        const signer = new Signer({
          api,
          accountId: account.id,
          userKey: account.userKey,
          signerKey: account.signerKey,
          db: device.db,
          wasm: fixture.wasm,
          log,
          relayCandidates: () => candidates,
          ...(writer === undefined ? {} : { jobWriter: writer }),
        });
        return {
          account: account.id,
          device: device.key.publicKey,
          jobs: new Jobs(api),
          log,
          current: ref,
          ...(writer === undefined ? {} : { writer }),
          run: (outcome, asking) => signer.handleShared(outcome, asking),
          close() {},
        };
      },
    });
  }

  async function settle(index: number, job: string): Promise<void> {
    const entry = deviceUnit(index);
    const ids = { account: entry.account.id, device: entry.device.key.publicKey, job };
    const row = await entry.mailbox.read(ids);
    // A repeated delivery of the same wait (the server pushes again under load) is decided once,
    // as the page does.
    if (row === undefined || decided.has(`${index}:${job}:${row.fence}`)) return;
    decided.add(`${index}:${job}:${row.fence}`);
    const choice = approver(row, index);
    approvals.push({
      device: index,
      job,
      method: row.display.method,
      choice: choice === "hold" ? "hold" : choice.action,
    });
    if (choice === "hold") return;
    if (!(await entry.mailbox.submit(row, choice, fixture.server.signed().now()))) return;
    await carryOut(index, job, row.fence);
  }

  /**
   * Carries out a press as the open page does: it wakes the device again about every 5 seconds while the request waits.
   * So a press that a slow disk of the server cuts off before its claim is late, not lost. Once the claim has an
   * answer, the server wakes the device.
   */
  async function carryOut(index: number, job: string, fence: number | undefined): Promise<void> {
    const { worker, account, device } = deviceUnit(index);
    const claims = () =>
      jobPosts(job, index).filter(
        ({ action, status }) => action === "claim" && status !== undefined,
      ).length;
    const before = claims();
    /* oxlint-disable eslint/no-await-in-loop -- one look after the other */
    for (let looks = 1; looks <= 3; looks += 1) {
      if (looks > 1) await delay(5000);
      await worker.resume(account.id, job);
      if (claims() > before) return;
      const outcome = await fixture.server
        .signed(device.key)
        .request<JobOutcome>("GET", `/v1/jobs/${job}/outcome`)
        .catch(() => null);
      if (outcome?.state !== "awaiting_approval" || outcome.approval?.fence !== fence) return;
    }
    /* oxlint-enable eslint/no-await-in-loop */
  }

  /** A device gives up one run of its work after 12 seconds. */
  const CUT_OFF_MS = 11_900;

  let handling = 0;
  async function handle(index: number, push: JobPush): Promise<void> {
    handling += 1;
    try {
      const { worker } = deviceUnit(index);
      const start = Date.now();
      await worker.push(push);
      // The service worker ticks once after each push. That matters if the push was cut off after the server had recorded
      // that the request waits for the user: the tick then finds the wait in the log and stores it. If the tick is cut
      // off too, or joins an older one, nothing is stored until a notice is tapped, Rime is opened or comes back, or a
      // later push ticks. The push has shown the approval notice all the same. This harness does not tap notices, so a
      // case can fail there although a device that shows notices would go on.
      if (Date.now() - start >= CUT_OFF_MS) await worker.tick(push.account_id);
      await settle(index, push.job_id);
    } finally {
      handling -= 1;
    }
  }

  /** Jobs that a device took over although `route` keeps it asleep. */
  const takenOver = new Set<string>();

  /**
   * Hands over the push of a job that arrived while the device was asleep. From then on it gets the later ones too: the
   * server sends them if this attempt is cut off, and nobody else may answer.
   */
  function takeOver(index: number, job: string): Promise<void> {
    takenOver.add(`${index}:${job}`);
    return handle(index, required(arrivals.find(({ push }) => push.job_id === job)).push);
  }

  /** A device records a finished connection just after its answer. This waits until it has. */
  const rested = () => expect.poll(() => handling, { timeout: 15_000 }).toBe(0);

  async function addDevice(index: number, device: Device, other?: Account): Promise<void> {
    const account = other ?? { id: accountId, userKey, signerKey };
    const worker = makeWorker(index, device, account);
    const disconnect = await fixture.push.subscribe(
      fixture.server.signed(device.key),
      async (value) => {
        const push = parsePushMessage(value);
        if (push?.type !== "job") return;
        arrivals.push({ device: index, push });
        if (route(index, push) || takenOver.has(`${index}:${push.job_id}`))
          await handle(index, push);
      },
    );
    units.set(index, {
      device,
      account,
      worker,
      mailbox: new SharedMailbox(device.db),
      disconnect,
    });
  }

  async function ensureBackup(): Promise<Device> {
    if (d2 !== undefined) return d2;
    d2 = await pair(fixture.server, d1.account, d1, (await current(d1.log)).anchor);
    await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
    await addDevice(2, d2);
    return d2;
  }

  function deviceUnit(index: number) {
    return required(units.get(index), `device ${index}`);
  }

  function jobPosts(job: string, device?: number) {
    return posts.filter(
      (post) => post.id === job && (device === undefined || post.device === device),
    );
  }

  function signSteps(job: string): number {
    return jobPosts(job).filter(({ step, status }) => step === "sign_user_event" && status === 200)
      .length;
  }

  /** The job since `seen` in which A signed. */
  function signJob(seen: Set<string>): string {
    return required(
      newJobs(seen).find((job) =>
        jobPosts(job).some(({ step, status }) => step === "sign_user_event" && status === 200),
      ),
      "sign job",
    );
  }

  function newJobs(seen: Set<string>): string[] {
    return [...new Set(arrivals.map(({ push }) => push.job_id))].filter((id) => !seen.has(id));
  }

  function seenJobs(): Set<string> {
    return new Set(arrivals.map(({ push }) => push.job_id));
  }

  async function nextJob(seen: Set<string>): Promise<string> {
    await expect.poll(() => newJobs(seen).length, { timeout: 8_000 }).toBeGreaterThan(0);
    return required(newJobs(seen)[0], "job");
  }

  function jobOutcome(job: string): Promise<JobOutcome> {
    return fixture.server.signed(d1.key).request<JobOutcome>("GET", `/v1/jobs/${job}/outcome`);
  }

  /** A new URI, with the scope chosen before it exists. It ends the URI made before it. */
  function bunkerUri(
    template: PermissionTemplate = approver === holdRequests ? "minimal" : "broad",
  ): Promise<string> {
    return page.createBunkerUri(expandTemplate(template, null));
  }

  function bunkerSession(key: Uint8Array, uri: string): Promise<BunkerSigner> {
    return parseBunkerInput(uri).then((pointer) =>
      BunkerSigner.fromBunker(key, required(pointer, "bunker pointer"), {
        pool,
        timeout: WAIT,
        onauth: (url) => {
          authUrls.push(url);
        },
      }),
    );
  }

  async function bunker(key = clientKey(), uri?: string): Promise<BunkerSigner> {
    const client = await bunkerSession(key, uri ?? (await bunkerUri()));
    await client.connect();
    return client;
  }

  async function sendNip46(key: Uint8Array, message: object, relay = invitation): Promise<void> {
    const content = nip44.encrypt(
      JSON.stringify(message),
      nip44.utils.getConversationKey(key, signerKey),
    );
    await Promise.any(
      pool.publish(
        [relay],
        finalizeEvent({ ...draft(), kind: 24133, tags: [["p", signerKey]], content }, key),
      ),
    );
  }

  function rust(name: string, caseName: string, args: string[], key = clientKey()) {
    const run = rustSession(caseName, args, fixture.caFile, bytesToHex(key));
    rustLogs.push({ name, output: run.output });
    return { run, key };
  }

  beforeAll(async () => {
    fixture = await launchSignerFixture(true, undefined, false, { manyApps: true });
    setDefaultCACertificates([...trusted, fixture.ca]);
    vi.stubGlobal("navigator", { locks: new SharedLocks() });
    await startAccount();
  }, 30_000);

  /**
   * The server lets one account use its keys for ECDH 120 times in 60 seconds: once for each claim, and once for each
   * encryption or decryption. All cases together need more. So once an account has more uses than this, the next case
   * starts with a new account. No case needs more than 40.
   */
  const ACCOUNT_USES = 75;
  let accounts = 0;
  let accountStart = 0;

  const ecdhUses = () =>
    posts
      .slice(accountStart)
      .filter(
        ({ action, step, status }) =>
          status === 200 && (action === "claim" || step === "ecdh_partial"),
      ).length;

  beforeEach(async () => {
    if (ecdhUses() <= ACCOUNT_USES) return;
    await rested();
    await Promise.all([...units.values()].map(({ disconnect }) => disconnect()));
    units.clear();
    const retired = [d1, d2].filter((device) => device !== undefined);
    cleanups.push(() => {
      dispose(...retired);
    });
    d2 = undefined;
    await startAccount();
  }, 30_000);

  function newOwner() {
    accounts += 1;
    return owner(fixture.server, accounts - 1);
  }

  /** Where a new app of this account finds the relay. */
  let invitation = "";

  /** The account that the cases use from here on, with its first device. */
  async function startAccount(): Promise<void> {
    accountStart = posts.length;
    d1 = await newOwner();
    accountId = d1.account;
    ({ user_key: userKey, signer_key: signerKey } = await devices(fixture.server.signed(d1.key)));
    invitation = await fixture.invitation(fixture.server.signed(d1.key));
    await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
    const ref = await observeCurrentDevice(d1.db, fixture.server.publicOrigin, {
      key: d1.key.publicKey,
      account: accountId,
    });
    page = new Signer({
      api: fixture.server.signed(d1.key),
      accountId,
      userKey,
      signerKey,
      db: d1.db,
      wasm: fixture.wasm,
      log: d1.log,
      ...(ref === undefined ? {} : { current: ref }),
    });
    await addDevice(1, d1);
    // Not the outbound relay: the nostrconnect cases check that its connections drop to zero.
    for (const relay of [fixture.builtin, fixture.external, fixture.switched]) monitor(relay);
    // The real server refreshes its local signer watch on its one-second tick.
    await delay(1100);
  }

  beforeEach(({ onTestFailed }) => {
    refusals.length = 0;
    caseStart = performance.now();
    onTestFailed(() => {
      console.error("refused or not answered by the server:", JSON.stringify(refusals, null, 1));
    });
  });

  afterAll(async () => {
    const directory = process.env["RIME_C2_LOG_DIR"];
    if (directory !== undefined) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(
        `${directory}/c2-shared.json`,
        JSON.stringify({ wire, approvals, posts, rust: rustLogs, authUrls }, null, 1),
      );
    }
    for (const subscription of monitors) subscription.close();
    pool.destroy();
    await Promise.all([...units.values()].map(({ disconnect }) => disconnect()));
    await fixture?.server.close();
    dispose(...[d1, d2].filter((device) => device !== undefined));
    for (const cleanup of cleanups) cleanup();
    vi.unstubAllGlobals();
    setDefaultCACertificates(trusted);
  });

  // ───── the protocol: API announcement, claim steps and the checkpoint format ─────

  test("shared announces API 2, refuses API 1 and publishes checkpoint v3 after a rotation", async () => {
    expect(fixture.protocol).toBeUndefined();
    expect(fixture.api).toBe(2);
    expect(jobProtocol).toBe(2);
    expect(await fixture.server.signed().server()).toMatchObject({
      api_version: 2,
      rules_id: currentSyncRules().rules_id,
    });
    const legacy = new ApiClient(
      fixture.server.publicOrigin,
      1,
      d1.key,
      undefined,
      fixture.server.address,
    );
    await expect(legacy.server()).rejects.toMatchObject({ code: "protocol_mismatch" });
    await expect(legacy.request("GET", "/v1/sync/records/after/0")).rejects.toMatchObject({
      code: "unavailable",
    });
    const api = fixture.server.signed(d1.key);
    const { records } = await api.request<SyncRecords>("GET", "/v1/sync/records/after/0");
    const first = required(records.find((entry) => entry.kind === "checkpoint"));
    const { header, checkpoint: info } = first;
    expect(header.rules_id).toBe(currentSyncRules().rules_id);
    const endpoint = `/v1/sync/checkpoints/${header.seq}`;
    const [parts, { wraps }] = await Promise.all([
      Promise.all(
        Array.from({ length: info.part_count }, (_, index) =>
          api.request<EpochPart>("GET", `${endpoint}/parts/${index}`),
        ),
      ),
      api.request<SyncKeyWraps>("GET", `${endpoint}/wraps`),
    ]);
    const wasm = await wasmForSync();
    const anchor = wasm.TrustAnchor.fromBytes(d1.anchor);
    try {
      const opened = anchor.open(d1.key, { header, info, parts, wraps });
      try {
        const bytes = opened.state;
        try {
          expect(decode(bytes)).toMatchObject({ version: 3 });
        } finally {
          bytes.fill(0);
        }
      } finally {
        opened.free();
      }
    } finally {
      anchor.free();
    }
  });

  // ───── connect, get_public_key, ping (#77: js_bunker_connect and js_get_public_key, js_ping) ─────

  test("js_bunker_connect, js_get_public_key and js_ping: a bunker URI connects without an approval", async () => {
    const seen = seenJobs();
    const key = clientKey();
    const client = await bunker(key);
    try {
      expect(client.bp.pubkey).toBe(signerKey);
      expect(await client.getPublicKey()).toBe(userKey);
      await expect(client.ping()).resolves.toBeUndefined();
      const [connectJob] = newJobs(seen);
      const job = required(connectJob, "connect job");
      expect(approvals.filter((entry) => entry.job === job)).toEqual([]);
      const actions = jobPosts(job).map(({ action, step }) => step ?? action);
      expect(actions[0]).toBe("claim");
      expect(actions).not.toContain("defer");
      expect(actions.filter((action) => action === "complete")).toEqual(["complete"]);
      expect(await jobOutcome(job)).toMatchObject({ state: "completed", session_applied: true });
      // No `auth_url` (owner decision Q-a) and one response per request ID on the wire.
      expect(repliesTo(key).some(({ result }) => result === "auth_url")).toBe(false);
    } finally {
      await client.close();
    }
  });

  /** Sends one raw request, as a client library puts it on the wire, and waits for its only answer. */
  async function rawRequest(key: Uint8Array, message: object): Promise<WireReply> {
    const id = opId();
    await sendNip46(key, { id, ...message });
    const answers = () => repliesTo(key).filter((reply) => reply.id === id);
    await expect.poll(() => answers().length, { timeout: 15_000 }).toBeGreaterThan(0);
    return required(answers()[0], "answer");
  }

  test("NDK's connect shape gets an ack, and never skips the secret", async () => {
    const key = clientKey();
    const secret = required(new URL(await bunkerUri()).searchParams.get("secret"));
    // NDK 3 leaves the signer key out of `connect` and accepts only "ack".
    const login = await rawRequest(key, { method: "connect", params: ["", secret] });
    expect(login).toMatchObject({ result: "ack" });
    expect((await current(d1.log)).bunker).toBeUndefined();
    expect(await rawRequest(key, { method: "get_public_key", params: [] })).toMatchObject({
      result: userKey,
    });
    approver = () => {
      throw new Error("An approval was requested");
    };
    try {
      // After a login NDK sends the user's key; the known session is confirmed.
      expect(await rawRequest(key, { method: "connect", params: [userKey] })).toMatchObject({
        result: "ack",
      });
      const stranger = clientKey();
      for (const [params, error] of [
        [[""], "secret_required"],
        [["", secret], "secret_invalid"],
        [["", "not-issued"], "secret_invalid"],
      ] as const) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one client, one request at a time
        expect(await rawRequest(stranger, { method: "connect", params })).toMatchObject({ error });
      }
      expect((await current(d1.log)).clients.get(getPublicKey(stranger))).toBeUndefined();
    } finally {
      approver = approveOnce;
    }
  }, 60_000);

  // ───── t507: the scope is chosen before the URI, and nothing is asked when an app uses it ─────

  const grantsOf = async (key: Uint8Array) =>
    (await current(d1.log)).permissionsV2?.(getPublicKey(key))?.signKinds;

  test("t507: nostr-tools with its default time limit connects and signs in the scope with no tap; another kind still asks", async () => {
    const uri = await bunkerUri("basic");
    const key = clientKey();
    approver = askNothing;
    // No `timeout`: the 30 seconds nostr-tools waits when an app sets nothing.
    const client = BunkerSigner.fromBunker(key, required(await parseBunkerInput(uri)), { pool });
    try {
      const seen = seenJobs();
      await client.connect();
      expect(verifyEvent({ ...(await client.signEvent(draft("no tap"))) })).toBe(true);
      const jobs = newJobs(seen);
      expect(approvals.filter(({ job }) => jobs.includes(job))).toEqual([]);
      expect(await grantsOf(key)).toEqual([...templates.basic]);
      expect((await current(d1.log)).pairing?.({ secret: secretOf(uri) })).toMatchObject({
        client: getPublicKey(key),
        state: "connected",
        permissions: { signKinds: [...templates.basic] },
      });

      approver = approveOnce;
      const before = approvals.length;
      await client.signEvent({ ...draft("outside the scope"), kind: 0 });
      expect(approvals.slice(before)).toMatchObject([{ method: "sign_event", choice: "once" }]);
    } finally {
      approver = approveOnce;
      await client.close();
    }
  }, 60_000);

  /** A live secret with one second left. The product always gives 600; this writes the same record. */
  async function expiringSecret(): Promise<string> {
    const secret = opId();
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the log's own append, without the fixed life
    const writer = d1.log as unknown as {
      append(after: PermissionSnapshot, record: LogRecord): Promise<AppendResult>;
    };
    const written = await writer.append(await current(d1.log), {
      kind: "issue_secret",
      secret,
      permissionsV2: expandTemplate("basic", null),
      expiresAt: fixture.server.signed(d1.key).now() + 1,
    });
    expect(written.result).toBe("appended");
    return secret;
  }

  test("t507: a used, replaced, cancelled, expired or unknown secret gives the app an error and asks nothing", async () => {
    const used = await bunkerUri("basic");
    const winner = clientKey();
    await (await bunker(winner, used)).close();
    const replaced = await bunkerUri("basic");
    const cancelled = await bunkerUri("basic");
    await page.cancelBunkerUri(secretOf(cancelled));
    approver = askNothing;
    try {
      const refuse = async (secret: string) => {
        const key = clientKey();
        expect(
          await rawRequest(key, { method: "connect", params: [signerKey, secret] }),
        ).toMatchObject({ error: "secret_invalid" });
        expect((await current(d1.log)).clients.get(getPublicKey(key))).toBeUndefined();
      };
      await refuse(secretOf(used));
      await refuse(secretOf(replaced));
      await refuse(secretOf(cancelled));
      await refuse("5e".repeat(32));
      const expired = await expiringSecret();
      await delay(2500);
      await refuse(expired);
      // The app that is connected keeps its session and its scope.
      expect(await grantsOf(winner)).toEqual([...templates.basic]);
    } finally {
      approver = approveOnce;
    }
  }, 90_000);

  test("t507: setting the device's clock ahead after the last answer of the server does not lengthen a new URI", async () => {
    const real = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockImplementation(() => real() + 30_000);
      const issued = await d1.log.issueBunkerSecret(
        await current(d1.log),
        expandTemplate("basic", null),
      );
      expect(issued.result).toBe("appended");
      const end = required((await current(d1.log)).bunker, "live URI").expiresAt;
      expect(end - Math.floor(real() / 1000)).toBeLessThanOrEqual(600);
    } finally {
      clock.mockRestore();
    }
  }, 60_000);

  test("t507: a blocked app is refused a live URI, and the URI stays unused", async () => {
    const key = clientKey();
    await (await bunker(key)).close();
    await rested();
    await append(d1.log, {
      kind: "restrict",
      client: getPublicKey(key),
      effect: { kind: "block" },
      operationId: opId(),
    });
    const secret = secretOf(await bunkerUri());
    expect(await rawRequest(key, { method: "connect", params: [signerKey, secret] })).toMatchObject(
      { error: "blocked" },
    );
    expect((await current(d1.log)).bunker?.secret).toBe(secret);
  }, 60_000);

  test("t507: the app's own request can only narrow the scope", async () => {
    const key = clientKey();
    const perms = "sign_event:7,sign_event:0,sign_event:30023,nip44_decrypt";
    const secret = secretOf(await bunkerUri("basic"));
    expect(
      await rawRequest(key, { method: "connect", params: [signerKey, secret, perms] }),
    ).toMatchObject({ result: "ack" });
    // The device confirms the session in the log just after it answers.
    await expect
      .poll(async () => (await current(d1.log)).permissionsV2?.(getPublicKey(key)), {
        timeout: 15_000,
      })
      .toEqual({ signKinds: [7], crypto: [] });
  }, 60_000);

  /** The answer, and the methods the user was asked about on the way. */
  async function asked(work: () => Promise<unknown>) {
    const before = approvals.length;
    const answer = await work();
    return { answer, asked: approvals.slice(before).map(({ method }) => method) };
  }

  test("t508: after one grant a DM app reads messages from new keys with no tap; it cannot encrypt or sign more, and asks again after a revocation on another device", async () => {
    const backup = await ensureBackup();
    stubStorage();
    const settings = (device: Device) => ({
      api: fixture.server.signed(device.key),
      log: device.log,
      accountId,
      signerKey,
    });
    // `perms` asks for DM reading. It gives nothing by itself.
    const key = clientKey();
    const perms = "sign_event,nip44_decrypt,nip04_decrypt";
    const secret = secretOf(await bunkerUri(defaultTemplate));
    expect(
      await rawRequest(key, { method: "connect", params: [signerKey, secret, perms] }),
    ).toMatchObject({ result: "ack" });
    const grants = async () => (await current(d1.log)).permissionsV2?.(getPublicKey(key));
    await expect
      .poll(grants, { timeout: 15_000 })
      .toEqual({ signKinds: [...templates.basic], crypto: [] });

    // Each message comes from a key that nobody has seen, as every NIP-17 gift wrap does.
    const wrapped = (text: string) => {
      const sender = generateSecretKey();
      const box = nip44.encrypt(text, nip44.utils.getConversationKey(sender, userKey));
      return asked(async () => {
        const params = [getPublicKey(sender), box];
        return (await rawRequest(key, { method: "nip44_decrypt", params })).result;
      });
    };
    const old = (text: string) => {
      const sender = generateSecretKey();
      return asked(async () => {
        const params = [getPublicKey(sender), nip04.encrypt(sender, userKey, text)];
        return (await rawRequest(key, { method: "nip04_decrypt", params })).result;
      });
    };
    expect(await wrapped("before")).toEqual({ answer: "before", asked: ["nip44_decrypt"] });

    const rowOn = async (device: Device) =>
      required(
        (await listClients(settings(device))).find((row) => row.client === getPublicKey(key)),
        "client row",
      );
    await setDecryptAll(settings(d1), await rowOn(d1), true);
    expect(await grants()).toEqual({
      signKinds: [...templates.basic],
      crypto: [],
      decryptAll: true,
    });
    expect(await wrapped("first sender")).toEqual({ answer: "first sender", asked: [] });
    expect(await wrapped("second sender")).toEqual({ answer: "second sender", asked: [] });
    expect(await old("an old message")).toEqual({ answer: "an old message", asked: [] });

    const stranger = getPublicKey(generateSecretKey());
    const others = [
      ["nip44_encrypt", [stranger, "text"]],
      ["nip04_encrypt", [stranger, "text"]],
      ["sign_event", [JSON.stringify({ ...draft("seal"), kind: 13 })]],
      ["sign_event", [JSON.stringify({ ...draft("wrap"), kind: 1059 })]],
      ["sign_event", [JSON.stringify({ ...draft("{}"), kind: 0 })]],
    ] as const;
    for (const [method, params] of others) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one client, one request at a time
      const { asked: methods } = await asked(() => rawRequest(key, { method, params }));
      expect(methods).toEqual([method]);
    }

    // A new connection of the same app is approved while an automatic answer is being made. The answer is not
    // sent, and the user is asked until the app's next request finds that this connection has failed.
    const jobId = opId();
    let approved = false;
    intercept = async (device, post) => {
      const reply = await post.send();
      if (!approved && device === 1 && stepOf(post.body) === "ecdh_partial") {
        approved = true;
        await append(backup.log, {
          kind: "decision",
          client: getPublicKey(key),
          requestId: jobId,
          requestHash: jobId,
          jobId,
          decision: { kind: "allow" },
          effect: { kind: "connect", permissionsV2: expandTemplate("minimal", null) },
          outbound: { executionFence: 1, jobDeadline: Math.floor(Date.now() / 1000) + 300 },
        });
      }
      return reply;
    };
    try {
      expect(await wrapped("not released")).toEqual({ answer: undefined, asked: [] });
    } finally {
      intercept = forwardJob;
    }
    expect(approved).toBe(true);
    expect(await wrapped("asked")).toEqual({ answer: "asked", asked: ["nip44_decrypt"] });
    failedJob = jobId;
    expect(await wrapped("third sender")).toEqual({ answer: "third sender", asked: [] });
    expect((await current(d1.log)).pending.has(jobId)).toBe(false);

    await setDecryptAll(settings(backup), await rowOn(backup), false);
    expect(await wrapped("after")).toEqual({ answer: "after", asked: ["nip44_decrypt"] });
    expect(await old("after")).toEqual({ answer: "after", asked: ["nip04_decrypt"] });
    expect(await grants()).toEqual({ signKinds: [...templates.basic], crypto: [] });
  }, 120_000);

  test("t540: a connected app that uses a new URI gets exactly its scope, and an old URI changes nothing", async () => {
    await ensureBackup();
    const key = clientKey();
    const first = await bunkerUri("basic");
    let client = await bunker(key, first);
    const api = fixture.server.signed(d1.key);
    const sessions = () => api.request<ClientSessionList>("GET", "/v1/sessions");
    try {
      // The device confirms the session in the log just after it answers.
      await expect.poll(() => grantsOf(key), { timeout: 15_000 }).toEqual([...templates.basic]);
      const before = await sessions();
      const sign = (event: ReturnType<typeof draft>) =>
        asked(async () => verifyEvent({ ...(await client.signEvent(event)) }));
      const profile = { ...draft("{}"), kind: 0 };
      expect(await sign(draft("in the first scope"))).toEqual({ answer: true, asked: [] });
      expect(await sign(profile)).toEqual({ answer: true, asked: ["sign_event"] });

      // Every device gets the request, and the app sends it once more under the same ID.
      const second = await bunkerUri("minimal");
      const login = { id: opId(), method: "connect", params: [signerKey, secretOf(second)] };
      const answers = () => repliesTo(key).filter(({ id }) => id === login.id);
      route = everyDevice;
      await sendNip46(key, login);
      await expect.poll(() => answers().length, { timeout: 15_000 }).toBeGreaterThan(0);
      route = primaryOnly;
      await sendNip46(key, login);
      const pairing = async () => (await current(d1.log)).pairing?.({ secret: secretOf(second) });
      await expect
        .poll(pairing, { timeout: 15_000 })
        .toMatchObject({ client: getPublicKey(key), state: "connected" });
      expect(new Set(answers().map(({ result }) => result))).toEqual(new Set(["ack"]));
      expect((await current(d1.log)).bunker).toBeUndefined();
      expect(await grantsOf(key)).toEqual([]);
      // Neither the earlier scope nor the five minutes for the same operation outlive the new connection.
      for (const event of [draft("after 最小"), profile])
        // oxlint-disable-next-line eslint/no-await-in-loop -- one client, one request at a time
        expect(await sign(event)).toEqual({ answer: true, asked: ["sign_event"] });

      // After a reload the app sends a URI again that it has used before.
      for (const uri of [first, second]) {
        /* oxlint-disable eslint/no-await-in-loop -- one client, one request at a time */
        await client.close();
        client = await bunker(key, uri);
        expect(await grantsOf(key)).toEqual([]);
        /* oxlint-enable eslint/no-await-in-loop */
      }
      expect(await sessions()).toEqual(before);

      // The app's own request narrows the new scope, as for a new app.
      const third = secretOf(await bunkerUri("basic"));
      expect(
        await rawRequest(key, { method: "connect", params: [signerKey, third, "sign_event:7"] }),
      ).toMatchObject({ result: "ack" });
      await expect.poll(() => grantsOf(key), { timeout: 15_000 }).toEqual([7]);
    } finally {
      route = primaryOnly;
      await client.close();
    }
  }, 90_000);

  test("t540: a connected app is refused the current URI once it has expired, and keeps its scope", async () => {
    const key = clientKey();
    await (await bunker(key, await bunkerUri("basic"))).close();
    // The device confirms the session in the log just after it answers; the next record must come after that.
    await expect.poll(() => grantsOf(key), { timeout: 15_000 }).toEqual([...templates.basic]);
    const secret = await expiringSecret();
    await delay(2500);
    expect(await rawRequest(key, { method: "connect", params: [signerKey, secret] })).toMatchObject(
      { error: "secret_invalid" },
    );
    expect(await grantsOf(key)).toEqual([...templates.basic]);
  }, 60_000);

  test("t540: until a new connection is settled nothing the app was allowed before is signed, and one that failed changes nothing", async () => {
    const key = clientKey();
    const client = await bunker(key, await bunkerUri("basic"));
    try {
      const sign = (event: ReturnType<typeof draft>) =>
        asked(async () => verifyEvent({ ...(await client.signEvent(event)) }));
      const profile = { ...draft("{}"), kind: 0 };
      expect(await sign(profile)).toEqual({ answer: true, asked: ["sign_event"] });
      // The same operation again within five minutes needs no second approval.
      expect(await sign(profile)).toEqual({ answer: true, asked: [] });

      const jobId = opId();
      await append(d1.log, {
        kind: "decision",
        client: getPublicKey(key),
        requestId: jobId,
        requestHash: jobId,
        jobId,
        decision: { kind: "allow" },
        effect: { kind: "connect", permissionsV2: expandTemplate("minimal", null) },
        consumeSecret: secretOf(await bunkerUri("minimal")),
      });
      expect(await sign(draft("waiting"))).toEqual({ answer: true, asked: ["sign_event"] });
      expect(await sign(profile)).toEqual({ answer: true, asked: ["sign_event"] });
      failedJob = jobId;
      expect(await sign(draft("the new connection failed"))).toEqual({ answer: true, asked: [] });
      expect(await grantsOf(key)).toEqual([...templates.basic]);
    } finally {
      failedJob = undefined;
      await client.close();
    }
  }, 60_000);

  /** Device 1 saves 今後自動 for a kind 1 request and stops before `at`, the next step of the job. */
  async function alwaysThenStop(key: Uint8Array, at: "claim" | "sign_user_event") {
    approver = holdRequests;
    const request = { method: "sign_event", params: [JSON.stringify(draft("pressed before"))] };
    const { job, id, row } = await heldRequest((sent) => sendNip46(key, { id: sent, ...request }));
    const stopped = Promise.withResolvers<void>();
    intercept = (device, post) => {
      if (device !== 1 || post.id !== job || (post.action !== at && stepOf(post.body) !== at))
        return post.send();
      stopped.resolve();
      return stopDevice();
    };
    const now = fixture.server.signed().now();
    expect(await deviceUnit(1).mailbox.submit(row, { action: "always" }, now)).toBe(true);
    await Promise.all([deviceUnit(1).worker.resume(accountId, job), stopped.promise]);
    const choices = (await current(d1.log)).shared?.choices;
    expect(choices?.get(`${job}:${row.fence}`)?.record.action).toBe("always");
    return {
      job,
      fence: row.fence,
      answer: () => repliesTo(key).find((reply) => reply.id === id),
      goOn: async () => {
        await expect
          .poll(async () => (await jobOutcome(job)).lease_expires_at, { timeout: 15_000 })
          .toBeUndefined();
        intercept = forwardJob;
        await retake(1, job);
      },
    };
  }

  /** The app uses a new 最小 URI, and device 2 alone answers it. `old` is not delivered to it. */
  async function connectOnBackup(key: Uint8Array, old: string): Promise<void> {
    const secret = secretOf(await bunkerUri("minimal"));
    route = (device, push) => device === 2 && push.job_id !== old;
    const params = [signerKey, secret];
    expect(await rawRequest(key, { method: "connect", params })).toMatchObject({ result: "ack" });
    const pairing = async () => (await current(d1.log)).pairing?.({ secret });
    await expect.poll(pairing, { timeout: 15_000 }).toMatchObject({ state: "connected" });
    route = primaryOnly;
  }

  test("t540: 今後自動 pressed before a new connection gives nothing after it, and pressed again it does", async () => {
    await ensureBackup();
    const key = clientKey();
    const client = await bunker(key, await bunkerUri("minimal"));
    const post = (content: string) =>
      asked(async () => verifyEvent({ ...(await client.signEvent(draft(content))) }));
    try {
      const old = await alwaysThenStop(key, "claim");
      await connectOnBackup(key, old.job);
      await old.goOn();
      // The old request waits for a new press, and nothing was signed or granted.
      const wait = await jobOutcome(old.job);
      expect(wait.state).toBe("awaiting_approval");
      expect(wait.approval?.fence).not.toBe(old.fence);
      expect(signSteps(old.job)).toBe(0);
      expect(await grantsOf(key)).toEqual([]);
      approver = approveOnce;
      expect(await post("a different post")).toEqual({ answer: true, asked: ["sign_event"] });

      approver = () => ({ action: "always" });
      await settle(1, old.job);
      await expect.poll(() => old.answer()?.result, { timeout: 15_000 }).toBeDefined();
      await expect.poll(() => grantsOf(key), { timeout: 15_000 }).toEqual([1]);
      expect(await post("allowed by the new press")).toEqual({ answer: true, asked: [] });
    } finally {
      approver = approveOnce;
      route = primaryOnly;
      intercept = forwardJob;
      await client.close();
    }
  }, 90_000);

  test("t540: a request already allowed by 今後自動 is refused when a new connection comes before its signature", async () => {
    await ensureBackup();
    const key = clientKey();
    await (await bunker(key, await bunkerUri("minimal"))).close();
    try {
      const old = await alwaysThenStop(key, "sign_user_event");
      await connectOnBackup(key, old.job);
      await old.goOn();
      await expect
        .poll(old.answer, { timeout: 15_000 })
        .toMatchObject({ error: "permission_changed" });
      await expect
        .poll(async () => (await current(d1.log)).pending.has(old.job), { timeout: 15_000 })
        .toBe(false);
      expect(await grantsOf(key)).toEqual([]);
    } finally {
      approver = approveOnce;
      route = primaryOnly;
      intercept = forwardJob;
    }
  }, 90_000);

  test("t540: 今後自動 pressed before a new connection that failed still counts", async () => {
    const key = clientKey();
    await (await bunker(key, await bunkerUri("minimal"))).close();
    try {
      const old = await alwaysThenStop(key, "claim");
      const jobId = opId();
      await append(d1.log, {
        kind: "decision",
        client: getPublicKey(key),
        requestId: jobId,
        requestHash: jobId,
        jobId,
        decision: { kind: "allow" },
        effect: { kind: "connect", permissionsV2: expandTemplate("minimal", null) },
        consumeSecret: secretOf(await bunkerUri("minimal")),
      });
      failedJob = jobId;
      await old.goOn();
      await expect.poll(() => old.answer()?.result, { timeout: 15_000 }).toBeDefined();
      await expect.poll(() => grantsOf(key), { timeout: 15_000 }).toEqual([1]);
    } finally {
      failedJob = undefined;
      approver = approveOnce;
      intercept = forwardJob;
    }
  }, 60_000);

  test("t507: two apps use one URI at the same moment on two devices: one connects, the other gets an error, a resend repeats the answer", async () => {
    await ensureBackup();
    route = everyDevice;
    approver = askNothing;
    try {
      const secret = secretOf(await bunkerUri("basic"));
      const apps = [clientKey(), clientKey()] as const;
      const messages = apps.map(() => ({
        id: opId(),
        method: "connect",
        params: [signerKey, secret],
      }));
      const answers = (index: number) =>
        repliesTo(required(apps[index])).filter(({ id }) => id === required(messages[index]).id);
      await Promise.all(apps.map((key, index) => sendNip46(key, required(messages[index]))));
      await expect
        .poll(() => [answers(0).length > 0, answers(1).length > 0], { timeout: 30_000 })
        .toEqual([true, true]);
      const results = [answers(0)[0], answers(1)[0]].map((reply) => reply?.result ?? reply?.error);
      expect(new Set(results)).toEqual(new Set(["ack", "secret_invalid"]));
      const won = results.indexOf("ack");
      const winner = required(apps[won]);
      await rested();
      const clients = (await current(d1.log)).clients;
      expect(apps.map((key) => clients.get(getPublicKey(key))?.connected === true)).toEqual([
        won === 0,
        won === 1,
      ]);

      const [first] = answers(won);
      const seen = seenJobs();
      await sendNip46(winner, required(messages[won]));
      const again = await nextJob(seen);
      await expect
        .poll(async () => (await jobOutcome(again)).response_event_id, { timeout: 15_000 })
        .toBe(required(first).event);
      expect(new Set(answers(won).map(({ event }) => event))).toEqual(
        new Set([required(first).event]),
      );
    } finally {
      approver = approveOnce;
      route = primaryOnly;
    }
  }, 90_000);

  test("a request that cannot be read is answered with an error and changes nothing", async () => {
    const key = clientKey();
    await (await bunker(key)).close();
    await rested();
    const clientPublic = getPublicKey(key);
    const api = fixture.server.signed(d1.key);
    const sessions = () => api.request<ClientSessionList>("GET", "/v1/sessions");
    const before = await sessions();
    const grants = (await current(d1.log)).clients.get(clientPublic);
    const seen = seenJobs();
    approver = () => {
      throw new Error("An approval was requested");
    };
    try {
      for (const message of [
        { method: "sign_event", params: [draft()] },
        { method: "sign_event" },
        { method: "sign_event", params: [JSON.stringify({ ...draft(), tags: undefined })] },
        { method: "connect", params: {} },
      ]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one client, one request at a time
        const reply = await rawRequest(key, message);
        expect(reply.error).toBe("invalid_request");
        expect(reply.result).toBeUndefined();
      }
      const jobs = newJobs(seen);
      expect(jobs.length).toBeGreaterThanOrEqual(4);
      for (const job of jobs) {
        const steps = jobPosts(job).map(({ step }) => step);
        expect(steps).not.toContain("sign_user_event");
        expect(steps).not.toContain("defer");
      }
      expect(await sessions()).toEqual(before);
      expect((await current(d1.log)).clients.get(clientPublic)).toEqual(grants);
      // A field Rime does not know does not stop a valid request.
      expect(
        await rawRequest(key, {
          jsonrpc: "2.0",
          method: "sign_event",
          params: [JSON.stringify(draft())],
        }),
      ).toHaveProperty("result");
    } finally {
      approver = approveOnce;
    }
  }, 60_000);

  test("nostr-tools reconnects with the same client key without approval or a change of grants", async () => {
    const key = clientKey();
    const uri = await bunkerUri();
    await (await bunker(key, uri)).close();
    await rested();
    const unusedSecret = secretOf(await bunkerUri());
    const noSecret = new URL(uri);
    noSecret.searchParams.delete("secret");
    const clientPublic = getPublicKey(key);
    const api = fixture.server.signed(d1.key);
    const sessions = () => api.request<ClientSessionList>("GET", "/v1/sessions");
    const before = await sessions();
    const grants = (await current(d1.log)).clients.get(clientPublic);
    approver = () => {
      throw new Error("Reconnect requested approval");
    };
    try {
      await (await bunker(key, uri)).close();
      const client = await bunker(key, noSecret.href);
      try {
        await expect(
          client.sendRequest("connect", [signerKey, secretOf(uri), "sign_event:2222"]),
        ).resolves.toBe("ack");
      } finally {
        await client.close();
      }
      expect(await sessions()).toEqual(before);
      const snapshot = await current(d1.log);
      expect(snapshot.clients.get(clientPublic)).toEqual(grants);
      expect(snapshot.bunker?.secret).toBe(unusedSecret);
      expect(grants?.connected).toBe(true);
    } finally {
      approver = approveOnce;
    }
  });

  test("a client known to B cannot reconnect to another account's B or bypass a block in the permission log", async () => {
    // #77 #3: a second account with its own B, served by its own shared device.
    const other = await newOwner();
    cleanups.push(() => {
      dispose(other);
    });
    await rotate(other.log, await rotationVersion(other.log, other.key.publicKey));
    const otherApi = fixture.server.signed(other.key);
    const { signer_key: otherB, user_key: otherA } = await devices(otherApi);
    expect(otherB).not.toBe(signerKey);
    await addDevice(4, other, { id: other.account, userKey: otherA, signerKey: otherB });
    route = (device) => device === 1 || device === 4;
    const key = clientKey();
    const uri = await bunkerUri();
    const first = await bunker(key, uri);
    const second = BunkerSigner.fromBunker(
      key,
      {
        ...required(await parseBunkerInput(uri)),
        pubkey: otherB,
        relays: [await fixture.invitation(otherApi)],
      },
      { pool, timeout: 8000 },
    );
    try {
      // The server refreshes its signer watch on its one-second tick.
      await delay(1100);
      // The first parameter is only a label: the event is addressed and encrypted to this B.
      await expect(first.sendRequest("connect", [otherB])).resolves.toBe("ack");
      // The same C with B's spent secret, and without a secret, is refused by the other account.
      await expect(second.connect()).rejects.toThrow("secret_invalid");
      await expect(second.sendRequest("connect", [otherB])).rejects.toThrow("secret_required");
      expect(await otherApi.request<ClientSessionList>("GET", "/v1/sessions")).toEqual({
        sessions: [],
      });
      expect((await current(other.log)).clients.get(getPublicKey(key))).toBeUndefined();

      const clientPublic = getPublicKey(key);
      await append(d1.log, {
        kind: "restrict",
        client: clientPublic,
        effect: { kind: "block" },
        operationId: opId(),
      });
      const { sessions } = await fixture.server
        .signed(d1.key)
        .request<ClientSessionList>("GET", "/v1/sessions");
      expect(sessions.find((row) => row.client_key === clientPublic)?.state).toBe("known");
      await expect(first.sendRequest("connect", [signerKey])).rejects.toThrow("blocked");
      await expect(first.signEvent(draft())).rejects.toThrow("blocked");
    } finally {
      route = primaryOnly;
      await Promise.all([first.close(), second.close()]);
    }
  }, 40_000);

  // ───── sign_event, nip04, nip44 ─────

  test("js_sign_event_verify: an independent verifier accepts A's event, signed once", async () => {
    const client = await bunker();
    try {
      const seen = seenJobs();
      const message = draft();
      const event = await client.signEvent(message);
      const independent = { ...event };
      expect(verifyEvent(independent)).toBe(true);
      expect(independent).toMatchObject({ ...message, pubkey: userKey });
      const job = required(newJobs(seen)[0], "sign job");
      expect(signSteps(job)).toBe(1);
      // The broad scope of the URI grants kind 1: no approval.
      expect(approvals.filter((entry) => entry.job === job)).toEqual([]);
      expect((await jobOutcome(job)).user_signature).toBeDefined();
    } finally {
      await client.close();
    }
  });

  test("js_nip04_round_trip and js_nip04_uniform_error", async () => {
    const client = await bunker();
    try {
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
    } finally {
      await client.close();
    }
  });

  test("js_nip44_round_trip in both directions with an independent peer", async () => {
    const client = await bunker();
    try {
      const peer = generateSecretKey();
      const peerPublic = getPublicKey(peer);
      const key = nip44.utils.getConversationKey(peer, userKey);
      expect(nip44.decrypt(await client.nip44Encrypt(peerPublic, "端末→相手"), key)).toBe(
        "端末→相手",
      );
      expect(await client.nip44Decrypt(peerPublic, nip44.encrypt("相手→端末", key))).toBe(
        "相手→端末",
      );
    } finally {
      await client.close();
    }
  });

  // ───── switch_relays ─────

  /** The server prepares one relay URL for an account only twice in 10 seconds, so a case can take one of its own. */
  const ownUrl = (name: string) => `${fixture.external}?case=${name}`;

  test("js_switch_relays_success and js_switch_relays_failure", async () => {
    const relay = ownUrl("switch");
    const client = await bunker();
    const issued = [...client.bp.relays];
    try {
      candidates = [`${fixture.external}-unavailable`];
      expect(await client.sendRequest("switch_relays", [])).toBe("null");
      expect(await client.switchRelays()).toBe(false);
      await client.ping();
      expect(client.bp.relays).toEqual(issued);
      candidates = [relay, "ws://127.0.0.1:1/relay"];
      expect(await client.switchRelays()).toBe(true);
      expect(client.bp.relays).toEqual([relay]);
      await client.ping();
      candidates = ["ws://127.0.0.1:1/relay"];
      expect(await client.sendRequest("switch_relays", [])).toBe("null");
      await client.ping();
    } finally {
      candidates = [];
      await client.close();
    }
  }, 45_000);

  test("switch_relays (shared): no success before the new relay's EOSE, the new route after it, and another C keeps the old route", async () => {
    // The same script as crates/rime-server/src/nip46/tests/relays.rs `exercise_switch`, on the shared store.
    const mover = await bunker();
    const sibling = await bunker();
    const hold = fixture.switchedRelay.holdEose();
    let released = false;
    try {
      candidates = [fixture.external];
      expect(await mover.switchRelays()).toBe(true);
      expect(await sibling.switchRelays()).toBe(true);
      expect([mover.bp.relays, sibling.bp.relays]).toEqual([
        [fixture.external],
        [fixture.external],
      ]);
      await Promise.all([mover.ping(), sibling.ping()]);

      candidates = [fixture.switched];
      let answeredAt: number | undefined;
      const switching = mover.switchRelays().then((switched) => {
        answeredAt = Date.now();
        return switched;
      });
      // The server subscribed on the new relay; its EOSE is held there.
      await expect.poll(hold.held, { timeout: 8_000 }).toBeGreaterThan(0);
      // The unrelated session on the old route works while the new relay has not sent EOSE.
      await expect(sibling.ping()).resolves.toBeUndefined();
      await delay(1500);
      expect(answeredAt).toBeUndefined();
      const releasedAt = Date.now();
      hold.release();
      released = true;
      expect(await switching).toBe(true);
      expect(required(answeredAt, "switch answer")).toBeGreaterThanOrEqual(releasedAt);
      expect(mover.bp.relays).toEqual([fixture.switched]);
      await expect(mover.ping()).resolves.toBeUndefined();
      // The old route stays for the other C of the same B.
      expect(sibling.bp.relays).toEqual([fixture.external]);
      await expect(sibling.ping()).resolves.toBeUndefined();
    } finally {
      if (!released) hold.release();
      candidates = [];
      await Promise.all([mover.close(), sibling.close()]);
    }
  }, 60_000);

  test("external relay backoff: after the WSS connection drops, the server resubscribes and the next request passes", async () => {
    const relay = ownUrl("backoff");
    const key = clientKey();
    const client = await bunker(key);
    try {
      candidates = [relay];
      expect(await client.switchRelays()).toBe(true);
      await client.ping();
    } finally {
      candidates = [];
      await client.close();
    }
    const before = fixture.externalRelay.subscriptions();
    fixture.externalRelay.drop();
    const started = Date.now();
    // The server reconnects with its exponential backoff (5 s with jitter) and subscribes again.
    await expect
      .poll(fixture.externalRelay.subscriptions, { timeout: 30_000, interval: 250 })
      .toBeGreaterThan(before);
    const reconnected = Date.now() - started;
    const known = await bunkerSession(
      key,
      `bunker://${signerKey}?relay=${encodeURIComponent(relay)}`,
    );
    try {
      await known.connect();
      await expect(known.ping()).resolves.toBeUndefined();
    } finally {
      await known.close();
    }
    process.stdout.write(`external relay resubscribed after ${reconnected} ms\n`);
  }, 60_000);

  // ───── logout and secrets ─────

  test("js_logout_denies_next_signature: the log removes the client before the ack, and secrets stay spent", async () => {
    const key = clientKey();
    const url = await bunkerUri();
    const client = await bunker(key, url);
    const pointer = required(await parseBunkerInput(url));
    const duplicate = BunkerSigner.fromBunker(clientKey(), pointer, { pool, timeout: WAIT });
    await expect(duplicate.connect()).rejects.toThrow("secret_invalid");
    await duplicate.close();
    const clientPublic = getPublicKey(key);
    const seen = seenJobs();
    let connectedAtComplete: boolean | undefined;
    intercept = async (device, post) => {
      if (post.action === "complete" && !seen.has(post.id))
        connectedAtComplete = (await current(deviceUnit(device).device.log)).clients.get(
          clientPublic,
        )?.connected;
      return post.send();
    };
    try {
      await client.logout();
    } finally {
      intercept = forwardJob;
    }
    expect(connectedAtComplete).toBe(false);
    const loggedOut = BunkerSigner.fromBunker(key, pointer, { pool, timeout: WAIT });
    await expect(loggedOut.connect()).rejects.toThrow("secret_invalid");
    await expect(loggedOut.signEvent(draft())).rejects.toThrow("not_connected");
    await loggedOut.close();
    const noSecret = { ...pointer, secret: null };
    const disconnected = BunkerSigner.fromBunker(key, noSecret, { pool, timeout: WAIT });
    const unknown = BunkerSigner.fromBunker(clientKey(), noSecret, { pool, timeout: WAIT });
    try {
      // An unknown C's first connect without an unspent secret is refused (L49 stays as it is).
      await expect(disconnected.connect()).rejects.toThrow("secret_required");
      await expect(unknown.connect()).rejects.toThrow("secret_required");
    } finally {
      await Promise.all([disconnected.close(), unknown.close()]);
    }
  });

  // ───── nostrconnect:// and the immediate switch (shared outbound) ─────

  test("nostr-tools switches relay immediately after a shared nostrconnect and accepts a client connect", async () => {
    const secret = clientKey();
    const old = fixture.outbound;
    const prior = old.subscriptions();
    const uri = createNostrConnectURI({
      clientPubkey: getPublicKey(secret),
      relays: [old.url],
      secret: opId(),
      name: "C2 shared",
      url: "https://client.example",
    });
    expect(readNostrConnect(uri)).toMatchObject({
      client: getPublicKey(secret),
      relays: [old.url],
    });
    const readyPool = new ReadyPool();
    const waiting = BunkerSigner.fromURI(secret, uri, { pool: readyPool, timeout: WAIT }, WAIT);
    void waiting.catch(() => {});
    candidates = [fixture.switched];
    try {
      await readyPool.ready.promise;
      expect((await page.sharedOutbound.connect(uri, "minimal")).kind).toBe("completed");
      const client = await waiting;
      try {
        expect(client.bp.pubkey).toBe(signerKey);
        await expect.poll(() => client.bp.relays, { timeout: 10_000 }).toEqual([fixture.switched]);
        await expect
          .poll(() => readyPool.synced.has(fixture.switched), { timeout: 5_000 })
          .toBe(true);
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
  }, 30_000);

  // ───── rust-nostr (#77: the rust_* cases) ─────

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
    "%s (shared)",
    async (label, scenario) => {
      if (scenario === "switch-success") candidates = [fixture.external, "ws://127.0.0.1:1"];
      if (scenario === "switch-failure") candidates = [`${fixture.external}-unavailable`];
      const { run, key } = rust(label, scenario, [await bunkerUri(), userKey, fixture.external]);
      try {
        expect(await run.done).toBe(true);
        expect(repliesTo(key).some(({ result }) => result === "auth_url")).toBe(false);
      } finally {
        run.child.kill();
        candidates = [];
      }
    },
    30_000,
  );

  test("rust-nostr switches relay immediately after a shared nostrconnect and reconnects on the returned relay", async () => {
    const old = fixture.outbound;
    const prior = old.subscriptions();
    candidates = [fixture.switched];
    const { run } = rust("rust outbound", "outbound", [old.url, userKey, fixture.switched]);
    void run.done.catch(() => {});
    try {
      const line = await run.firstLine;
      await expect.poll(old.subscriptions, { timeout: 5_000 }).toBeGreaterThan(prior);
      expect((await page.sharedOutbound.connect(line, "minimal")).kind).toBe("completed");
      expect(await run.done).toBe(true);
      expect(old.subscriptions()).toBeGreaterThanOrEqual(prior + 2);
      await expect.poll(old.connections, { timeout: 5_000 }).toBe(0);
    } finally {
      run.child.kill();
      candidates = [];
    }
  }, 30_000);

  // ───── pending, deny and expiry (added row of §6.1) ─────

  /** A connected C whose sign requests the approver holds; the reply on the relay is awaited separately. */
  async function heldRequest(
    send: (id: string) => Promise<void>,
  ): Promise<{ job: string; id: string; row: SharedApprovalRow }> {
    const id = `held-${opId()}`;
    const seen = seenJobs();
    await send(id);
    const job = await nextJob(seen);
    await expect
      .poll(() => approvals.some((entry) => entry.job === job), { timeout: 8_000 })
      .toBe(true);
    const row = required(
      await deviceUnit(1).mailbox.read({ account: accountId, device: d1.key.publicKey, job }),
      "pending approval",
    );
    return { job, id, row };
  }

  async function pendingCase(
    outcomeOf: "approve" | "deny" | "expire",
    send: (id: string) => Promise<void>,
    replies: () => WireReply[],
  ) {
    approver = holdRequests;
    try {
      const { job, id, row } = await heldRequest(send);
      // While the approval waits: one current fence, no response on the relay, no `auth_url`, no expiry yet.
      expect(await jobOutcome(job)).toMatchObject({ state: "awaiting_approval" });
      const wait = required((await jobOutcome(job)).approval, "approval wait");
      expect(wait.fence).toBe(row.fence);
      const pending = (await current(d1.log)).shared?.pendingApprovals.get(`${job}:${row.fence}`);
      expect(pending?.record).toMatchObject({
        jobId: job,
        requestId: id,
        approvalFence: row.fence,
      });
      await delay(1500);
      expect(replies().filter((reply) => reply.id === id)).toEqual([]);
      if (outcomeOf === "expire") {
        fixture.server.expireOutboundJob(job, Math.floor(Date.now() / 1000) - 1);
        await expect
          .poll(async () => (await jobOutcome(job)).state, { timeout: 10_000 })
          .toBe("expired_with_response");
      } else {
        const choice: SharedSelection =
          outcomeOf === "deny" ? { action: "deny" } : { action: "once" };
        expect(await deviceUnit(1).mailbox.submit(row, choice, fixture.server.signed().now())).toBe(
          true,
        );
        await deviceUnit(1).worker.resume(accountId, job);
      }
      await expect
        .poll(() => replies().filter((reply) => reply.id === id).length, {
          timeout: 10_000,
        })
        .toBe(1);
      const reply = replies().find((entry) => entry.id === id);
      const final = await jobOutcome(job);
      expect(final.response_event_id ?? reply?.event).toBe(reply?.event);
      expect(replies().some(({ result }) => result === "auth_url")).toBe(false);
      return { job, id, reply: required(reply, "reply") };
    } finally {
      approver = approveOnce;
    }
  }

  test.each(["approve", "deny", "expire"] as const)(
    "nostr-tools: a pending sign request is answered once after %s, with no early error or auth_url",
    async (decision) => {
      const key = clientKey();
      approver = holdRequests;
      const client = await bunker(key);
      try {
        const { reply, job } = await pendingCase(
          decision,
          (id) => sendNip46(key, { id, method: "sign_event", params: [JSON.stringify(draft())] }),
          () => repliesTo(key),
        );
        if (decision === "approve") {
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the NIP-46 result is the event JSON; verifyEvent checks it
          const event = JSON.parse(required(reply.result, "result")) as NostrEvent;
          expect(verifyEvent(event)).toBe(true);
          expect(event.pubkey).toBe(userKey);
          expect(signSteps(job)).toBe(1);
        } else {
          expect(reply.error).toBe(decision === "deny" ? "approval_denied" : EXPIRY_ERROR);
          expect(signSteps(job)).toBe(0);
        }
      } finally {
        approver = approveOnce;
        await client.close();
      }
    },
    40_000,
  );

  async function rustConnected(): Promise<Uint8Array> {
    const key = clientKey();
    const previous = approver;
    approver = holdRequests;
    try {
      const uri = new URL(await bunkerUri());
      const secret = required(uri.searchParams.get("secret"));
      const { run } = rust(
        "rust connect for raw requests",
        "request",
        [
          invitation,
          userKey,
          signerKey,
          opId(),
          "connect",
          JSON.stringify([signerKey, secret]),
          "30",
        ],
        key,
      );
      expect(JSON.parse(await run.next())).toHaveProperty("sent");
      expect(JSON.parse(await run.next())).toMatchObject({ result: "ack" });
      expect(await run.done).toBe(true);
    } finally {
      approver = previous;
    }
    return key;
  }

  test.each(["approve", "deny", "expire"] as const)(
    "rust-nostr: a pending sign request is answered once after %s, with no early error or auth_url",
    async (decision) => {
      const key = await rustConnected();
      let answer: Promise<unknown> | undefined;
      const { reply, job } = await pendingCase(
        decision,
        async (id) => {
          const { run } = rust(
            `rust pending ${decision}`,
            "request",
            [
              fixture.builtin,
              userKey,
              signerKey,
              id,
              "sign_event",
              JSON.stringify([JSON.stringify({ ...draft("rust pending"), pubkey: userKey })]),
              "60",
            ],
            key,
          );
          expect(JSON.parse(await run.next())).toMatchObject({ sent: id });
          answer = run.next().then((line) => JSON.parse(line) as unknown);
          void answer.catch(() => {});
        },
        () => repliesTo(key),
      );
      const printed = await required(answer, "rust answer");
      if (decision === "approve") {
        expect(printed).toMatchObject({ verified: true });
        expect(signSteps(job)).toBe(1);
        expect(reply.result).toBeDefined();
      } else {
        const error = decision === "deny" ? "approval_denied" : EXPIRY_ERROR;
        expect(printed).toMatchObject({ error });
        expect(reply.error).toBe(error);
        expect(signSteps(job)).toBe(0);
      }
    },
    60_000,
  );

  test("a denial racing the expiry selects one response, and the same request ID gets that response again", async () => {
    const key = clientKey();
    approver = holdRequests;
    const client = await bunker(key);
    try {
      const params = [JSON.stringify(draft("deny and expiry race"))];
      const { job, id, row } = await heldRequest((requestId) =>
        sendNip46(key, { id: requestId, method: "sign_event", params }),
      );
      // The page records the denial, then the server expires the wait before the worker resumes.
      expect(
        await deviceUnit(1).mailbox.submit(row, { action: "deny" }, fixture.server.signed().now()),
      ).toBe(true);
      fixture.server.expireOutboundJob(job, Math.floor(Date.now() / 1000) - 1);
      await expect
        .poll(async () => (await jobOutcome(job)).state, { timeout: 10_000 })
        .toBe("expired_with_response");
      const selected = required((await jobOutcome(job)).response_event_id, "expiry response ID");
      await deviceUnit(1).worker.resume(accountId, job);
      // The outcome records the choice before the separate outbox publisher delivers it.
      const replies = () => repliesTo(key).filter((reply) => reply.id === id);
      await expect
        .poll(replies, { timeout: 10_000 })
        .toEqual([expect.objectContaining({ event: selected, error: EXPIRY_ERROR })]);
      expect(signSteps(job)).toBe(0);
      // Redelivery of the same request ID: no new decision; the chosen response or a closed job.
      const seen = seenJobs();
      await sendNip46(key, { id, method: "sign_event", params });
      const again = await nextJob(seen);
      await expect
        .poll(async () => (await jobOutcome(again)).state, { timeout: 8_000 })
        .not.toBe("open");
      expect(signSteps(again)).toBe(0);
      expect(approvals.filter((entry) => entry.job === again)).toEqual([]);
      expect((await jobOutcome(again)).response_event_id).toBe(selected);
      expect(replies()).toHaveLength(1);
      process.stdout.write(
        `deny/expiry race redelivery: ${JSON.stringify({
          state: (await jobOutcome(again)).state,
          replies: replies().map(({ error, result }) => error ?? result),
        })}\n`,
      );
    } finally {
      approver = approveOnce;
      await client.close();
    }
  }, 40_000);

  // ───── 60 seconds and 5 minutes (added row of §6.1; the nostr-tools case is shared-worker-e2e G1) ─────

  test("rust-nostr gives up after 60 s; after a once approval the same ID gets the original and a new ID signs under the 5-minute source", async () => {
    const key = await rustConnected();
    const clientPublic = getPublicKey(key);
    approver = holdRequests;
    const seen = seenJobs();
    const { run } = rust(
      "rust late approval",
      "late",
      [`bunker://${signerKey}?relay=${encodeURIComponent(fixture.builtin)}`, userKey],
      key,
    );
    void run.done.catch(() => {});
    try {
      // The SDK first reconnects the known C (no approval), then sends the sign request that is held.
      const held = () => approvals.find((entry) => !seen.has(entry.job) && entry.choice === "hold");
      await expect.poll(held, { timeout: 15_000 }).toBeDefined();
      const job = required(held(), "held sign job").job;
      const timedOut: unknown = JSON.parse(await run.next());
      expect(timedOut).toMatchObject({ stage: "timeout", kind: "Timeout" });
      expect(isRecord(timedOut) ? timedOut["waited"] : undefined).toBeGreaterThanOrEqual(59);
      expect(await jobOutcome(job)).toMatchObject({ state: "awaiting_approval" });
      const row = required(
        await deviceUnit(1).mailbox.read({ account: accountId, device: d1.key.publicKey, job }),
        "late approval",
      );
      const requestId = required(
        (await current(d1.log)).shared?.pendingApprovals.get(`${job}:${row.fence}`)?.record
          .requestId,
        "request ID",
      );
      expect(
        await deviceUnit(1).mailbox.submit(row, { action: "once" }, fixture.server.signed().now()),
      ).toBe(true);
      await deviceUnit(1).worker.resume(accountId, job);
      const original = await jobOutcome(job);
      expect(original).toMatchObject({ state: "completed" });
      approver = () => {
        throw new Error("The retry asked again");
      };
      run.send(JSON.stringify({ id: requestId }));
      // rust-nostr verified A's event in the replayed response (the original result, not a new signature).
      const replayed: unknown = JSON.parse(await run.next());
      expect(replayed).toMatchObject({ stage: "replayed" });
      expect(isRecord(replayed) ? replayed["event"] : undefined).toMatch(/^[0-9a-f]{64}$/u);
      expect(JSON.parse(await run.next())).toMatchObject({ stage: "retried" });
      expect(await run.done).toBe(true);
      // The same ID republished the original response; the new ID used the once source of the original choice.
      const replies = repliesTo(key).filter((reply) => reply.id === requestId);
      expect(new Set(replies.map(({ event }) => event))).toEqual(
        new Set([original.response_event_id]),
      );
      const settled = await current(d1.log);
      const choice = [...(settled.shared?.choices.values() ?? [])].find(
        ({ record }) => record.jobId === job,
      );
      // The new-ID retry is answered with A's event for the same draft (the event ID hashes the draft).
      const retryRequest = repliesTo(key).find(
        (reply) =>
          reply.id !== requestId &&
          reply.result?.includes("rust-nostr approved after the client stopped waiting") === true,
      );
      const decision = settled.currentRequest(
        clientPublic,
        String(required(retryRequest).id),
      )?.original;
      expect(decision?.onceSource).toMatchObject({
        jobId: job,
        expiresAt: required(choice).createdAt + 300,
      });
    } finally {
      approver = approveOnce;
      run.child.kill();
    }
  }, 120_000);

  // ───── two devices: first claim, handoff and revocation ─────

  test("two_devices_claim_once: both devices get the job and one A signature is made", async () => {
    await ensureBackup();
    route = everyDevice;
    const client = await bunker();
    try {
      const seen = seenJobs();
      const event = await client.signEvent(draft("two devices"));
      expect(verifyEvent({ ...event })).toBe(true);
      const job = required(newJobs(seen).at(-1), "sign job");
      expect(
        arrivals
          .filter(({ push }) => push.job_id === job)
          .map(({ device }) => device)
          .toSorted((left, right) => left - right),
      ).toEqual([1, 2]);
      expect(signSteps(job)).toBe(1);
      expect(
        jobPosts(job).filter(({ action, status }) => action === "complete" && status === 200),
      ).toHaveLength(1);
    } finally {
      route = primaryOnly;
      await client.close();
    }
  });

  test("handoff_after_decision: the backup completes a job the primary decided, and A signs once", async () => {
    await ensureBackup();
    const client = await bunker();
    const stopped = Promise.withResolvers<string>();
    let halted: string | undefined;
    intercept = (device, post) => {
      // The primary stops after its decision append and does not come back for this job.
      if (device === 1 && (post.id === halted || stepOf(post.body) === "sign_user_event")) {
        halted = post.id;
        stopped.resolve(post.id);
        return Promise.reject(new Error("Device stopped after the decision append"));
      }
      return post.send();
    };
    try {
      const signed = client.signEvent(draft("handoff"));
      void signed.catch(() => {});
      const job = await stopped.promise;
      await expect
        .poll(async () => (await jobOutcome(job)).lease_expires_at, { timeout: 15_000 })
        .toBeUndefined();
      await takeOver(2, job);
      const event = await signed;
      expect(verifyEvent({ ...event })).toBe(true);
      expect(signSteps(job)).toBe(1);
      expect(jobPosts(job, 2).filter(({ step }) => step === "sign_user_event")).toHaveLength(1);
    } finally {
      intercept = forwardJob;
      await client.close();
    }
  }, 40_000);

  test("rust-nostr: both devices get the job, one A signature, and a handoff after the decision signs once", async () => {
    await ensureBackup();
    route = everyDevice;
    try {
      const seen = seenJobs();
      const { run } = rust("rust two devices", "sign", [await bunkerUri(), userKey]);
      expect(await run.done).toBe(true);
      const job = signJob(seen);
      expect(
        arrivals
          .filter(({ push }) => push.job_id === job)
          .map(({ device }) => device)
          .toSorted((left, right) => left - right),
      ).toEqual([1, 2]);
      expect(signSteps(job)).toBe(1);
    } finally {
      route = primaryOnly;
    }

    const stopped = Promise.withResolvers<string>();
    let halted: string | undefined;
    intercept = (device, post) => {
      if (device === 1 && (post.id === halted || stepOf(post.body) === "sign_user_event")) {
        halted = post.id;
        stopped.resolve(post.id);
        return stopDevice();
      }
      return post.send();
    };
    const seen = seenJobs();
    const { run } = rust("rust handoff", "sign", [await bunkerUri(), userKey]);
    void run.done.catch(() => {});
    try {
      const job = await stopped.promise;
      await expect
        .poll(async () => (await jobOutcome(job)).lease_expires_at, { timeout: 15_000 })
        .toBeUndefined();
      await takeOver(2, job);
      expect(await run.done).toBe(true);
      expect(signJob(seen)).toBe(job);
      expect(signSteps(job)).toBe(1);
      expect(jobPosts(job, 2).filter(({ step }) => step === "sign_user_event")).toHaveLength(1);
    } finally {
      intercept = forwardJob;
      run.child.kill();
    }
  }, 60_000);

  test.each(["block", "logout", "revoke"] as const)(
    "a handoff after %s answers sign_event and nip44_encrypt with permission_changed, without A signing or ECDH",
    async (restriction) => {
      // #77 #23–25: a signature and an ECDH operation start separately; the primary stops at the
      // first effect step of each, after its decision append, and never returns to those jobs.
      const backup = await ensureBackup();
      const key = clientKey();
      const client = await bunker(key);
      const halted = new Map<string, string>();
      const bothStopped = Promise.withResolvers<void>();
      const backupSteps: string[] = [];
      intercept = (device, post) => {
        const step = stepOf(post.body);
        if (device === 1 && halted.has(post.id)) return stopDevice();
        if (step === "sign_user_event" || step === "ecdh_partial") {
          if (device === 1) {
            halted.set(post.id, step);
            if (halted.size === 2) bothStopped.resolve();
            return stopDevice();
          }
          backupSteps.push(step);
        }
        return post.send();
      };
      try {
        const seen = seenJobs();
        const signing = answerOf(client.signEvent(draft("handoff after narrowing")));
        const encrypting = answerOf(
          client.nip44Encrypt(getPublicKey(generateSecretKey()), "inherit after narrowing"),
        );
        await bothStopped.promise;
        expect([...halted.values()].toSorted()).toEqual(["ecdh_partial", "sign_user_event"]);
        await append(backup.log, {
          kind: "restrict",
          client: getPublicKey(key),
          effect: { kind: restriction },
          operationId: opId(),
        });
        for (const job of halted.keys()) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- each job's lease ends before the backup takes it
          await expect
            .poll(async () => (await jobOutcome(job)).lease_expires_at, { timeout: 15_000 })
            .toBeUndefined();
          // oxlint-disable-next-line eslint/no-await-in-loop -- the backup takes the jobs one by one
          await retake(2, job);
        }
        // The client gets the refusal (its own wait is 120 s, longer than this case).
        expect(await signing).toBe("permission_changed");
        expect(await encrypting).toBe("permission_changed");
        // Each taken-over job completed with exactly the answer the client received.
        for (const job of halted.keys()) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- read each job's outcome
          const result = await jobOutcome(job);
          expect(result).toMatchObject({ state: "completed" });
          const event = required(result.response_event_id, "selected response");
          // The test's own relay watch is a separate subscription: it can see the selected response
          // after the client did, so wait (bounded) for that event before checking its content.
          const observed = () => repliesTo(key).find((reply) => reply.event === event);
          // oxlint-disable-next-line eslint/no-await-in-loop -- one selected response per job
          await expect.poll(observed, { timeout: 10_000 }).toBeDefined();
          expect(observed()).toMatchObject({ error: "permission_changed" });
          expect(
            jobPosts(job).filter(
              ({ step, status }) =>
                (step === "sign_user_event" || step === "ecdh_partial") && status === 200,
            ),
          ).toEqual([]);
        }
        expect(newJobs(seen).filter((job) => !halted.has(job))).toEqual([]);
        expect(backupSteps).toEqual([]);
      } finally {
        intercept = forwardJob;
        await client.close();
      }
    },
    60_000,
  );

  test("tampered_log_is_rejected before a stale device signs", async () => {
    const backup = await ensureBackup();
    const key = clientKey();
    const clientPublic = getPublicKey(key);
    const client = await bunker(key);
    await client.close();
    await expect
      .poll(async () => (await current(backup.log)).clients.get(clientPublic)?.connected, {
        timeout: 6_000,
      })
      .toBe(true);
    const written = await append(d1.log, {
      kind: "restrict",
      client: clientPublic,
      effect: { kind: "revoke" },
      operationId: opId(),
    });
    syncFault = (device, records) => {
      if (device !== 2) return;
      for (const entry of records.records)
        if (entry.kind === "record" && entry.record.header.seq === written.seq)
          entry.record.header.sig = "0".repeat(128);
    };
    route = () => false;
    try {
      const seen = seenJobs();
      await sendNip46(key, { id: opId(), method: "sign_event", params: [JSON.stringify(draft())] });
      const job = await nextJob(seen);
      await handle(2, required(arrivals.find(({ push }) => push.job_id === job)).push);
      const result = await jobOutcome(job);
      expect(result.user_signature).toBeUndefined();
      expect(result.response_event_id).toBeUndefined();
      expect(signSteps(job)).toBe(0);
      // The job is still open. Unanswered, the server would deliver it into the next cases.
      syncFault = undefined;
      expect((await backup.log.catchUp(written.seq)).result).toBe("current");
      approver = denyAll;
      await takeOver(2, job);
      expect(await jobOutcome(job)).toMatchObject({ state: "completed" });
      expect(signSteps(job)).toBe(0);
    } finally {
      approver = approveOnce;
      syncFault = undefined;
      route = primaryOnly;
    }
  });

  // ───── t520: requests at the same moment ─────

  /** Answers within this do not wait for the server's next delivery of a job, 15 seconds after the last one. */
  const AT_ONCE_MS = 12_000;

  test.each([
    ["one device", primaryOnly],
    ["two devices", everyDevice],
  ])(
    "t520: two and five requests at the same moment are all answered within seconds (%s)",
    async (_name, devicesAwake) => {
      await ensureBackup();
      const client = await bunker();
      const { shares, note } = sharesByClaim();
      const seen = seenJobs();
      route = devicesAwake;
      intercept = (_device, post) => {
        note(post);
        return post.send();
      };
      try {
        for (const count of [2, 5]) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one burst after the other
          const answers = await Promise.all(
            Array.from({ length: count }, (_, index) =>
              timed(client.signEvent(draft(`${count} at once: ${index}`))),
            ),
          );
          for (const { answer, ms } of answers) {
            expect(verifyEvent({ ...answer })).toBe(true);
            expect(ms).toBeLessThan(AT_ONCE_MS);
          }
        }
        const jobs = newJobs(seen);
        expect(jobs).toHaveLength(7);
        for (const job of jobs) expect(signSteps(job)).toBe(1);
        expect(shares.size).toBeGreaterThan(0);
        expect([...shares.values()].filter((sent) => sent.size !== 1)).toEqual([]);
      } finally {
        intercept = forwardJob;
        route = primaryOnly;
        await client.close();
      }
    },
    60_000,
  );

  /** Another record comes first while the server computes: it refuses the effect and ends the lease. */
  const loseLease: Intercept = async (_device, { id, body }) => {
    await append(required(d2).log, { kind: "cancel", jobId: opId() });
    const lease = isRecord(body) ? body["lease"] : undefined;
    await fixture.server.signed(d1.key).request("POST", `/v1/jobs/${id}/release`, { lease });
    return Response.json(
      { error: { code: "conflict", message: "operation conflicts with stored state" } },
      { status: 409 },
    );
  };
  /** Also those that the server refused: a run counts them too. */
  const claimsBy = (job: string, device: number) =>
    jobPosts(job, device).filter(({ action }) => action === "claim").length;

  test.each([
    ["the request is answered by one more run", "answered"],
    ["also by one that takes 4 s, as on a slow device", "slow"],
    ["a block during the wait is obeyed, and nothing is signed", "blocked"],
    ["the other device that took it meanwhile answers it alone", "taken"],
    ["a run that had decided on a refusal is not repeated", "refused"],
    ["nor is one whose recorded decision is a refusal", "denied"],
  ] as const)(
    "t567: device 1 loses its four claims to records of device 2: %s",
    async (_name, course) => {
      await ensureBackup();
      const key = clientKey();
      const client = await bunker(key);
      await rested();
      if (course === "denied") await restrictApp(key, "block");
      const seen = seenJobs();
      const { shares, note } = sharesByClaim();
      const lost = Promise.withResolvers<void>();
      let job = "";
      let losses = 0;
      let second: Promise<void> | undefined;
      intercept = async (device, post) => {
        note(post);
        if (device === 1 && post.action === "release" && claimsBy(job, 1) === 4) lost.resolve();
        const effect = stepOf(post.body) === "sign_user_event" || post.action === "complete";
        if (course === "slow" && post.action === "complete") await delay(4000);
        if (device !== 1 || !effect || losses === 4) return post.send();
        job = post.id;
        losses += 1;
        const reply = await loseLease(device, post);
        // The refusal needs a lease of its own, and that takes the claims that are left.
        if (course === "refused" && losses === 2) {
          await restrictApp(key, "block");
          losses = 4;
        }
        return reply;
      };
      try {
        const work = timed(answerOf(client.signEvent(draft("overtaken"))));
        await lost.promise;
        if (course === "blocked") await restrictApp(key, "block");
        if (course === "taken")
          second = handle(2, required(arrivals.find(({ push }) => push.job_id === job)).push);
        if (course === "refused" || course === "denied") {
          await rested();
          expect(claimsBy(job, 1)).toBe(4);
          await handle(1, required(arrivals.find(({ push }) => push.job_id === job)).push);
        }
        const { answer, ms } = await work;
        await second;
        await rested();
        expect(ms).toBeLessThan(AT_ONCE_MS);
        expect(newJobs(seen)).toEqual([job]);
        // Twice the block comes after the recorded "allow" of the first claim, once before the request.
        const refusal = {
          blocked: "permission_changed",
          refused: "permission_changed",
          denied: "blocked",
        };
        const expected = Object.entries(refusal).find(([at]) => at === course)?.[1];
        expect(answer).toBe(expected ?? "answered without an error");
        expect(signSteps(job)).toBe(expected === undefined ? 1 : 0);
        if (course === "answered" || course === "slow") expect(claimsBy(job, 1)).toBe(5);
        if (course === "taken") expect([claimsBy(job, 1), claimsBy(job, 2)]).toEqual([4, 1]);
        expect([...shares.values()].filter((sent) => sent.size !== 1)).toEqual([]);
      } finally {
        intercept = forwardJob;
        await client.close();
      }
    },
    60_000,
  );

  test("t520: a request that hangs does not keep the next one of the same device waiting", async () => {
    const client = await bunker();
    const paused = Promise.withResolvers<string>();
    const wake = Promise.withResolvers<void>();
    let hanging: string | undefined;
    intercept = async (_device, post) => {
      if (post.action === "complete") hanging ??= post.id;
      if (post.action === "complete" && post.id === hanging) {
        paused.resolve(post.id);
        await wake.promise;
      }
      return post.send();
    };
    try {
      const first = client.signEvent(draft("hangs"));
      void first.catch(() => {});
      await paused.promise;
      const next = await timed(client.signEvent(draft("comes next")));
      expect(verifyEvent({ ...next.answer })).toBe(true);
      expect(next.ms).toBeLessThan(AT_ONCE_MS);
      wake.resolve();
      expect(verifyEvent({ ...(await first) })).toBe(true);
    } finally {
      wake.resolve();
      intercept = forwardJob;
      await client.close();
    }
  }, 60_000);

  const restrictApp = (key: Uint8Array, kind: "revoke" | "logout" | "block" = "revoke") =>
    append(d1.log, {
      kind: "restrict",
      client: getPublicKey(key),
      effect: { kind },
      operationId: opId(),
    });

  // A revoked app stays connected, so its request is asked instead of signed.
  test.each([
    ["revoke", "approval_denied", 1],
    ["logout", "not_connected", 0],
    ["block", "blocked", 0],
  ] as const)(
    "t520: a %s between the first and the second judgement is obeyed: %s, within seconds",
    async (restriction, expected, questions) => {
      const key = clientKey();
      const client = await bunker(key);
      // The device records the finished connection after its answer. That append is not the one to disturb.
      await rested();
      expect((await current(d1.log)).clients.get(getPublicKey(key))?.connected).toBe(true);
      let restricted = 0;
      beforeAppend = async (device) => {
        if (device !== 1 || restricted > 0) return;
        restricted += 1;
        await restrictApp(key, restriction);
      };
      approver = denyAll;
      try {
        const seen = seenJobs();
        const { answer, ms } = await timed(answerOf(client.signEvent(draft("judged twice"))));
        expect(restricted).toBe(1);
        expect(answer).toBe(expected);
        expect(ms).toBeLessThan(AT_ONCE_MS);
        const job = required(newJobs(seen)[0]);
        expect(approvals.filter((entry) => entry.job === job)).toHaveLength(questions);
        expect(jobPosts(job).filter(({ step }) => step === "sign_user_event")).toEqual([]);
      } finally {
        approver = approveOnce;
        beforeAppend = undefined;
        await client.close();
      }
    },
    60_000,
  );

  test.each(["sign_user_event", "ecdh_partial", "complete"])(
    "t520: a %s that arrives late, after a revoke was judged, is refused by the server; the app gets only the refusal",
    async (point) => {
      const key = clientKey();
      const client = await bunker(key);
      let original: (() => Promise<Response>) | undefined;
      let sends = 0;
      const late: { status: number; lost: boolean }[] = [];
      intercept = async (_device, post) => {
        const step = stepOf(post.body) ?? post.action;
        if (step === point) sends += 1;
        if (step === point && sends === 1) {
          // The device sees a network failure and sends again, but the first bytes are still on their way.
          original = () => post.send();
          throw new TypeError("fetch failed");
        }
        if (step === point && sends === 2) await restrictApp(key);
        const reply = await post.send();
        if (step === "authorize" && sends > 1 && original !== undefined) {
          // They arrive at the worst moment: right after the server authorized the refusal.
          const arrives = original;
          original = undefined;
          const answer = await arrives();
          late.push({
            status: answer.status,
            lost: (await answer.text()).includes("lease_lost"),
          });
        }
        return reply;
      };
      try {
        const seen = seenJobs();
        const { answer, ms } = await timed(
          answerOf(
            point === "ecdh_partial"
              ? client.nip44Encrypt(getPublicKey(generateSecretKey()), "withdrawn")
              : client.signEvent(draft("withdrawn")),
          ),
        );
        expect(late).toEqual([{ status: 409, lost: true }]);
        expect(answer).toBe("permission_changed");
        expect(ms).toBeLessThan(AT_ONCE_MS);
        const result = await jobOutcome(required(newJobs(seen)[0]));
        expect(result.user_signature === undefined).toBe(point !== "complete");
        // The connection's answer, and the refusal that the server selected for this request.
        await expect.poll(() => repliesTo(key).length).toBe(2);
        expect(repliesTo(key)[1]).toMatchObject({
          event: result.response_event_id,
          error: "permission_changed",
        });
      } finally {
        intercept = forwardJob;
        await client.close();
      }
    },
    60_000,
  );

  test.each(["sign_user_event", "ecdh_partial", "complete"])(
    "t546: two workers of one device that cannot see each other's fence: the older one's allowed %s, arriving after a block that the newer one answers, is refused",
    async (point) => {
      const key = clientKey();
      const sender = generateSecretKey();
      const peer = getPublicKey(sender);
      const box = nip44.encrypt("secret", nip44.utils.getConversationKey(sender, userKey));
      const scope = { signKinds: [1], crypto: [{ method: "nip44_decrypt" as const, peer }] };
      const client = await bunker(key, await page.createBunkerUri(scope));
      const db = await secondStorage(d1.db);
      const account = { id: accountId, userKey, signerKey };
      const older = 1;
      const newer = 3;
      const second = makeWorker(newer, { ...d1, db }, account);
      const allowed = Promise.withResolvers<void>();
      const judged = Promise.withResolvers<void>();
      const waiting = Promise.withResolvers<void>();
      const late: { status: number; lost: boolean }[] = [];
      let work: Promise<void> | undefined;
      intercept = async (device, post) => {
        // The newer worker saw a job without a lease, and claims it once the older one has its lease.
        if (device === newer && post.action === "claim" && late.length === 0) {
          waiting.resolve();
          await allowed.promise;
        }
        const at = (stepOf(post.body) ?? post.action) === point;
        if (device === older && post.action === "claim") await waiting.promise;
        if (device === older && at && late.length === 0) {
          // The allowed effect is on its way when the block enters the log.
          await restrictApp(key, "block");
          allowed.resolve();
          await judged.promise;
          const reply = await post.send();
          late.push({
            status: reply.status,
            lost: (await reply.clone().text()).includes("lease_lost"),
          });
          return reply;
        }
        const reply = await post.send();
        if (device === newer && stepOf(post.body) === "authorize") {
          // It arrives right after the server authorized the refusal.
          judged.resolve();
          await expect.poll(() => late.length).toBe(1);
        }
        return reply;
      };
      // Earlier cases leave a second device and jobs that the server can still deliver.
      const seen = seenJobs();
      route = (device, push) => {
        if (device !== 1 || seen.has(push.job_id)) return false;
        work ??= second.push(push);
        return true;
      };
      try {
        const { answer, ms } = await timed(
          answerOf(
            point === "ecdh_partial"
              ? client.nip44Decrypt(peer, box)
              : client.signEvent(draft("blocked")),
          ),
        );
        await work;
        expect(late).toEqual([{ status: 409, lost: true }]);
        expect(answer).toBe("permission_changed");
        expect(ms).toBeLessThan(AT_ONCE_MS);
        const result = await jobOutcome(required(newJobs(seen)[0]));
        expect(result.user_signature === undefined).toBe(point !== "complete");
      } finally {
        judged.resolve();
        allowed.resolve();
        waiting.resolve();
        intercept = forwardJob;
        route = primaryOnly;
        await client.close();
        db.close();
      }
    },
    60_000,
  );

  test.each([
    ["the log refused for a moment", "sign_user_event"],
    ["the log refused for a moment", "ecdh_partial"],
    ["the log refused for a moment", "complete"],
    ["the refusing worker has no signature left", "sign_user_event"],
    ["the refusing worker has no signature left", "complete"],
  ])(
    "t546: %s: a third worker is allowed and joins the lease of that refusal; its %s, arriving after a block, is refused",
    async (ground, point) => {
      // Without a signature left, the refusal follows an authorized "allow", so it is the second authorization.
      const refusal = ground === "the log refused for a moment" ? 1 : 2;
      const key = clientKey();
      const app = getPublicKey(key);
      const sender = generateSecretKey();
      const peer = getPublicKey(sender);
      const box = nip44.encrypt("secret", nip44.utils.getConversationKey(sender, userKey));
      const scope = { signKinds: [1], crypto: [{ method: "nip44_decrypt" as const, peer }] };
      const client = await bunker(key, await page.createBunkerUri(scope));
      const account = { id: accountId, userKey, signerKey };
      const [refusing, joining] = [3, 4];
      const stores = [await secondStorage(d1.db), await secondStorage(d1.db)];
      const others = stores.map((db, index) =>
        makeWorker(index === 0 ? refusing : joining, { ...d1, db }, account),
      );
      if (refusal === 2) {
        const reservedAt = fixture.server.signed().now();
        await rawPut(
          required(stores[0]),
          STORES.permissionLog,
          [fixture.server.publicOrigin, accountId, d1.key.publicKey, "auto-sign"],
          {
            lastSeen: reservedAt,
            entries: Array.from({ length: 10 }, () => ({
              client: app,
              eventKind: 1,
              reservedAt,
              job: opId(),
            })),
          },
        );
      }
      const recorded = Promise.withResolvers<void>();
      const refused = Promise.withResolvers<void>();
      const blocked = Promise.withResolvers<void>();
      const again = Promise.withResolvers<void>();
      const gates = [recorded, refused, blocked, again];
      const late: { status: number; lost: boolean }[] = [];
      const connection = opId();
      let authorized = 0;
      let joined = false;
      intercept = async (device, post) => {
        const at = stepOf(post.body) ?? post.action;
        if (device === 1 && at === "authorize") {
          // The first worker ends after its "allow" entered the log. A new connection of the app makes the next one refuse.
          if (refusal === 2 || (await current(d1.log)).pending.has(connection)) return stopDevice();
          await append(d1.log, {
            kind: "decision",
            client: app,
            requestId: connection,
            requestHash: connection,
            jobId: connection,
            decision: { kind: "allow" },
            effect: { kind: "connect", permissionsV2: scope },
          });
          return stopDevice();
        }
        if (device === refusing && at === "claim") await recorded.promise;
        if (device === joining && at === "claim") await refused.promise;
        if (device === joining && at === point && !joined) {
          joined = true;
          await restrictApp(key, "block");
          blocked.resolve();
          await again.promise;
          const reply = await post.send();
          late.push({
            status: reply.status,
            lost: (await reply.clone().text()).includes("lease_lost"),
          });
          return reply;
        }
        const reply = await post.send();
        if (device === 1 && at === "release") recorded.resolve();
        if (device === refusing && at === "authorize" && reply.ok) {
          authorized += 1;
          if (authorized === refusal) {
            // The connection ends, so the app is allowed again when the third worker joins this lease.
            if (refusal === 1) await append(d1.log, { kind: "cancel", jobId: connection });
            refused.resolve();
            await blocked.promise;
          } else if (authorized > refusal && late.length === 0) {
            again.resolve();
            await expect.poll(() => late.length).toBe(1);
          }
        }
        return reply;
      };
      let work: Promise<unknown> | undefined;
      const seen = seenJobs();
      route = (device, push) => {
        if (device !== 1 || work !== undefined || seen.has(push.job_id)) return false;
        work = Promise.all(others.map((worker) => worker.push(push)));
        return true;
      };
      try {
        const answer = await answerOf(
          point === "ecdh_partial"
            ? client.nip44Decrypt(peer, box)
            : client.signEvent(draft("joined")),
        );
        await work;
        expect(late).toEqual([{ status: 409, lost: true }]);
        expect(answer).toBe("permission_changed");
      } finally {
        for (const gate of gates) gate.resolve();
        intercept = forwardJob;
        route = primaryOnly;
        await client.close();
        for (const db of stores) db.close();
      }
    },
    60_000,
  );

  test("t546: a refusal that the server authorized stays the answer, although the log then allows the app again", async () => {
    const key = clientKey();
    const app = getPublicKey(key);
    const scope = { signKinds: [1], crypto: [] };
    const client = await bunker(key, await page.createBunkerUri(scope));
    const db = await secondStorage(d1.db);
    const second = makeWorker(3, { ...d1, db }, { id: accountId, userKey, signerKey });
    const recorded = Promise.withResolvers<void>();
    const connection = opId();
    let cancelled = false;
    intercept = async (device, post) => {
      const at = stepOf(post.body) ?? post.action;
      if (device === 1 && at === "authorize") {
        // The first worker ends after its "allow" entered the log. A new connection of the app makes the next one refuse.
        if (!(await current(d1.log)).pending.has(connection))
          await append(d1.log, {
            kind: "decision",
            client: app,
            requestId: connection,
            requestHash: connection,
            jobId: connection,
            decision: { kind: "allow" },
            effect: { kind: "connect", permissionsV2: scope },
          });
        return stopDevice();
      }
      if (device === 1 && at === "release") {
        recorded.resolve();
        return stopDevice();
      }
      const reply = await post.send();
      if (device === 3 && at === "authorize" && reply.ok && !cancelled) {
        cancelled = true;
        await append(d1.log, { kind: "cancel", jobId: connection });
      }
      return reply;
    };
    let work: Promise<void> | undefined;
    const seen = seenJobs();
    route = (device, push) => {
      if (device !== 1 || seen.has(push.job_id)) return false;
      // The first worker leaves its lease behind, so the next one has a lease of its own from the start.
      work ??= recorded.promise.then(() => second.push(push));
      return true;
    };
    try {
      const answer = await answerOf(client.signEvent(draft("allowed again")));
      await work;
      expect(cancelled).toBe(true);
      expect(answer).toBe("permission_changed");
      expect(signSteps(required(newJobs(seen)[0]))).toBe(0);
    } finally {
      recorded.resolve();
      intercept = forwardJob;
      route = primaryOnly;
      await client.close();
      db.close();
    }
  }, 60_000);

  test.each(["sign_user_event", "ecdh_partial"])(
    't546: a worker judged "allow" but another one of the device recorded a refusal first: no %s is ever sent',
    async (point) => {
      const key = clientKey();
      const sender = generateSecretKey();
      const peer = getPublicKey(sender);
      const box = nip44.encrypt("secret", nip44.utils.getConversationKey(sender, userKey));
      const scope = { signKinds: [1], crypto: [{ method: "nip44_decrypt" as const, peer }] };
      const client = await bunker(key, await page.createBunkerUri(scope));
      await rested();
      expect((await current(d1.log)).clients.get(getPublicKey(key))?.connected).toBe(true);
      const db = await secondStorage(d1.db);
      const second = makeWorker(3, { ...d1, db }, { id: accountId, userKey, signerKey });
      const judged = Promise.withResolvers<void>();
      const refused = Promise.withResolvers<void>();
      const again = Promise.withResolvers<void>();
      let held = false;
      beforeAppend = async (device) => {
        if (device !== 1 || held) return;
        held = true;
        // This worker is about to record its "allow". The other one judges after the block and records first.
        await restrictApp(key, "block");
        judged.resolve();
        await refused.promise;
      };
      intercept = async (device, post) => {
        if (device === 3 && post.action === "claim") await judged.promise;
        const reply = await post.send();
        if (stepOf(post.body) !== "authorize" || !reply.ok) return reply;
        if (device === 1) again.resolve();
        else {
          refused.resolve();
          await again.promise;
        }
        return reply;
      };
      let work: Promise<void> | undefined;
      // Earlier cases leave a second device and jobs that the server can still deliver.
      const seen = seenJobs();
      route = (device, push) => {
        if (device !== 1 || seen.has(push.job_id)) return false;
        work ??= second.push(push);
        return true;
      };
      try {
        const answer = await answerOf(
          point === "ecdh_partial"
            ? client.nip44Decrypt(peer, box)
            : client.signEvent(draft("two verdicts")),
        );
        await work;
        expect(answer).toBe("blocked");
        const job = required(newJobs(seen)[0]);
        const authorized = jobPosts(job).filter(({ step }) => step === "authorize");
        expect(new Set(authorized.map(({ device }) => device))).toEqual(new Set([1, 3]));
        expect(jobPosts(job).filter(({ step }) => step === point)).toEqual([]);
        expect((await jobOutcome(job)).user_signature).toBeUndefined();
      } finally {
        for (const gate of [judged, refused, again]) gate.resolve();
        beforeAppend = undefined;
        intercept = forwardJob;
        route = primaryOnly;
        await client.close();
        db.close();
      }
    },
    60_000,
  );

  test.each(["ecdh_partial", "complete"])(
    "t520: a smaller connection of the same app, confirmed just before %s, takes back an automatic decryption",
    async (point) => {
      const key = clientKey();
      const sender = generateSecretKey();
      const peer = getPublicKey(sender);
      const box = nip44.encrypt("secret", nip44.utils.getConversationKey(sender, userKey));
      const scope = { signKinds: [], crypto: [{ method: "nip44_decrypt" as const, peer }] };
      const client = await bunker(key, await page.createBunkerUri(scope));
      const before = approvals.length;
      // The stored permission answers without a tap.
      expect(await client.nip44Decrypt(peer, box)).toBe("secret");
      expect(approvals.length).toBe(before);
      const uri = createNostrConnectURI({
        clientPubkey: getPublicKey(key),
        relays: [fixture.outbound.url],
        secret: opId(),
        name: "C2 smaller",
      });
      let job: string | undefined;
      let connected: string | undefined;
      const refused: number[] = [];
      intercept = async (_device, post) => {
        const at = (stepOf(post.body) ?? post.action) === point;
        if (at && job === undefined) {
          job = post.id;
          connected = (await page.sharedOutbound.connect(uri, "minimal")).kind;
        }
        const reply = await post.send();
        // The log moved, so this effect is refused once, and the device judges again.
        if (at && post.id === job) refused.push(reply.status);
        return reply;
      };
      try {
        const answer = await answerOf(client.nip44Decrypt(peer, box));
        expect(connected).toBe("completed");
        expect((await current(d1.log)).permissionsV2?.(getPublicKey(key))).toEqual({
          signKinds: [],
          crypto: [],
        });
        expect(refused[0]).toBe(409);
        expect(answer).toBe("permission_changed");
        expect(approvals.length).toBe(before);
        expect(repliesTo(key).filter(({ result }) => result === "secret")).toHaveLength(1);
      } finally {
        intercept = forwardJob;
        await client.close();
      }
    },
    60_000,
  );

  test.each([
    ["sign_user_event", "another app", "answered without an error"],
    ["sign_user_event", "this app", "permission_changed"],
    ["complete", "another app", "answered without an error"],
    ["complete", "this app", "permission_changed"],
    ["ecdh_partial", "another app", "answered without an error"],
    ["ecdh_partial", "this app", "permission_changed"],
  ])(
    "t520: just before %s, a revoke of %s: %s, within seconds and with one share for each nonce",
    async (point, target, expected) => {
      const other = clientKey();
      await (await bunker(other)).close();
      const key = clientKey();
      const client = await bunker(key);
      const { shares, note } = sharesByClaim();
      let revoked = 0;
      intercept = async (_device, post) => {
        note(post);
        if (revoked === 0 && (stepOf(post.body) ?? post.action) === point) {
          revoked += 1;
          await restrictApp(target === "this app" ? key : other);
        }
        return post.send();
      };
      try {
        const seen = seenJobs();
        const { answer, ms } = await timed(
          answerOf(
            point === "ecdh_partial"
              ? client.nip44Encrypt(getPublicKey(generateSecretKey()), "moved")
              : client.signEvent(draft(`moved at ${point}`)),
          ),
        );
        expect(revoked).toBe(1);
        expect(answer).toBe(expected);
        expect(ms).toBeLessThan(AT_ONCE_MS);
        const job = required(newJobs(seen)[0]);
        const signs =
          point === "complete" || (point !== "ecdh_partial" && target === "another app");
        expect(signSteps(job)).toBe(signs ? 1 : 0);
        expect(shares.size).toBeGreaterThan(0);
        expect([...shares.values()].filter((sent) => sent.size !== 1)).toEqual([]);
      } finally {
        intercept = forwardJob;
        await client.close();
      }
    },
    60_000,
  );

  // ───── t555: a job does not read the log again where the server compares the head anyway ─────

  const JUDGED = ["bind_request", "read", "append", "read", "authorize"];
  const ANSWERED = ["append", "read", "authorize", "complete"];

  test.each(["sign_user_event", "ecdh_partial"])(
    "t555: one automatic answer with %s reads the log three times",
    async (effect) => {
      const key = clientKey();
      const peer = getPublicKey(generateSecretKey());
      const scope = { signKinds: [1], crypto: [{ method: "nip44_encrypt" as const, peer }] };
      const client = await bunker(key, await page.createBunkerUri(scope));
      await rested();
      expect((await current(d1.log)).clients.get(getPublicKey(key))?.connected).toBe(true);
      try {
        const from = trail.length;
        await (effect === "ecdh_partial"
          ? client.nip44Encrypt(peer, "counted")
          : client.signEvent(draft("counted")));
        const steps = trail.slice(from).map(({ at }) => at);
        expect(steps.slice(0, steps.indexOf("complete") + 1)).toEqual([
          "claim",
          ...JUDGED,
          effect,
          ...ANSWERED,
        ]);
      } finally {
        await client.close();
      }
    },
    60_000,
  );

  /** Every place where a read was dropped, as the call after it: its name, and which of them in one automatic answer. */
  const DROPPED = [
    ["append", 1],
    ["authorize", 1],
    ["effect", 1],
    ["append", 2],
    ["authorize", 2],
  ] as const;

  /** Runs `change` right before `device` sends its `nth` call of that name. */
  function arriveBefore(
    device: number,
    [name, nth]: readonly [string, number],
    change: () => Promise<unknown>,
  ) {
    const arrival: { at?: number } = {};
    let seen = 0;
    const pass = async (index: number, call: string) => {
      const named =
        call === "sign_user_event" || call === "ecdh_partial" ? [call, "effect"] : [call];
      if (index !== device || !named.includes(name)) return;
      seen += 1;
      if (seen !== nth) return;
      arrival.at = trail.length - 1;
      await change();
    };
    beforeAppend = (index) => pass(index, "append");
    intercept = async (index, post) => {
      await pass(index, stepOf(post.body) ?? post.action);
      return post.send();
    };
    return arrival;
  }

  /** The call that the change overtook is refused, and that device then reads the log before anything else. */
  function expectReadAgain(device: number, { at }: { at?: number }): void {
    const [overtaken, next] = trail
      .slice(required(at, "arrival"))
      .filter((e) => e.device === device);
    expect(overtaken).toMatchObject({ refused: true });
    expect(next).toMatchObject({ at: "read" });
  }

  test.each(
    (
      [
        ["block", "sign_user_event"],
        ["logout", "ecdh_partial"],
      ] as const
    ).flatMap(([kind, effect]) => DROPPED.map(([name, nth]) => [kind, name, nth, effect] as const)),
  )(
    "t555: a %s right before %s %i of an automatic %s is obeyed, and the app gets the refusal",
    async (kind, name, nth, effect) => {
      const key = clientKey();
      const sender = generateSecretKey();
      const peer = getPublicKey(sender);
      const box = nip44.encrypt("secret", nip44.utils.getConversationKey(sender, userKey));
      const scope = { signKinds: [1], crypto: [{ method: "nip44_decrypt" as const, peer }] };
      const client = await bunker(key, await page.createBunkerUri(scope));
      // The device records the finished connection after its answer. That append is not the one to overtake.
      await rested();
      expect((await current(d1.log)).clients.get(getPublicKey(key))?.connected).toBe(true);
      const seen = seenJobs();
      const arrival = arriveBefore(1, [name, nth], () => restrictApp(key, kind));
      try {
        const { answer, ms } = await timed(
          answerOf(
            effect === "ecdh_partial"
              ? client.nip44Decrypt(peer, box)
              : client.signEvent(draft("overtaken")),
          ),
        );
        const recorded = kind === "block" ? "blocked" : "not_connected";
        expect(answer).toBe(name === "append" && nth === 1 ? recorded : "permission_changed");
        expect(ms).toBeLessThan(AT_ONCE_MS);
        expectReadAgain(1, arrival);
        const job = required(newJobs(seen)[0]);
        const effects = jobPosts(job).filter(({ step }) => step === effect);
        // Only what the server had carried out before the change, and it never reaches the app.
        const before = nth === 2 ? 1 : 0;
        expect(effects.filter(({ status }) => status === 200)).toHaveLength(before);
        expect((await jobOutcome(job)).user_signature === undefined).toBe(
          before === 0 || effect === "ecdh_partial",
        );
      } finally {
        beforeAppend = undefined;
        intercept = forwardJob;
        await client.close();
      }
    },
    60_000,
  );

  /** A device of its own for one case, which ends with its revocation. */
  async function guest() {
    const device = await pair(fixture.server, d1.account, d1, (await current(d1.log)).anchor);
    await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
    await addDevice(GUEST, device);
    return {
      revoke: async () => {
        await revokeDevice(fixture.server.signed(d1.key), device.key.publicKey);
        await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
      },
      leave: async () => {
        await deviceUnit(GUEST).disconnect();
        units.delete(GUEST);
        dispose(device);
      },
    };
  }
  const GUEST = 5;

  // The server alone refuses a revoked device: at the log's route, and at the job's steps. So one place of each is
  // enough, and of the steps the one that would give a signature.
  test.each([
    ["append", 1],
    ["effect", 1],
  ] as const)(
    "t555: a device revoked right before its %s %i does nothing more, and another device answers",
    async (name, nth) => {
      const key = clientKey();
      const client = await bunker(key);
      const { revoke, leave } = await guest();
      const seen = seenJobs();
      const arrival = arriveBefore(GUEST, [name, nth], revoke);
      let work: Promise<void> | undefined;
      let started = false;
      route = (device, push) => {
        if (device !== GUEST || seen.has(push.job_id)) return false;
        started = true;
        work ??= deviceUnit(GUEST).worker.push(push);
        return false;
      };
      try {
        const signing = client.signEvent(draft("another device answers"));
        void signing.catch(() => {});
        const job = await nextJob(seen);
        await expect.poll(() => started, { timeout: 8_000 }).toBe(true);
        await work;
        const after = trail.slice(required(arrival.at)).filter(({ device }) => device === GUEST);
        expect(after.some(({ at }) => at === "complete")).toBe(false);
        expect(
          jobPosts(job, GUEST).filter(
            ({ step, status }) => step === "sign_user_event" && status === 200,
          ),
        ).toHaveLength(0);
        await takeOver(1, job);
        expect(verifyEvent({ ...(await signing) })).toBe(true);
        expect(signSteps(job)).toBe(1);
        expect(
          jobPosts(job, 1).filter(({ action, status }) => action === "complete" && status === 200),
        ).toHaveLength(1);
      } finally {
        beforeAppend = undefined;
        intercept = forwardJob;
        route = primaryOnly;
        await client.close();
        await leave();
      }
    },
    60_000,
  );

  test.each(DROPPED)(
    "t555: the device whose press allowed a signature is revoked right before %s %i: nothing is signed for it",
    async (name, nth) => {
      approver = holdRequests;
      const client = await bunker();
      const { revoke, leave } = await guest();
      const seen = seenJobs();
      route = (device, push) => !seen.has(push.job_id) && device === GUEST;
      try {
        const answered = answerOf(client.signEvent(draft("pressed on the other device")));
        const job = await nextJob(seen);
        await expect.poll(async () => (await jobOutcome(job)).state).toBe("awaiting_approval");
        await expect.poll(() => approvals.some((entry) => entry.job === job)).toBe(true);
        route = () => false;
        // The press enters the log on that device, and this one carries it out.
        const { mailbox, account, device, worker } = deviceUnit(GUEST);
        const ids = { account: account.id, device: device.key.publicKey, job };
        const form = required(await mailbox.read(ids));
        expect(await mailbox.submit(form, { action: "once" }, fixture.server.signed().now())).toBe(
          true,
        );
        intercept = (index, post) =>
          index === GUEST && post.action === "claim" ? stopDevice() : post.send();
        await worker.resume(account.id, job);
        // The permit for a repeated request is recorded first, so the decision is the second record.
        const arrival = arriveBefore(1, [name, name === "append" ? nth + 1 : nth], revoke);
        approver = denyAll;
        await deviceUnit(1).worker.resume(accountId, job);
        expectReadAgain(1, arrival);
        // Before the decision was recorded, the user is asked again.
        if (name === "append" && nth === 1) await settle(1, job);
        expect(await answered).toBe(
          name === "append" && nth === 1 ? "approval_denied" : "permission_changed",
        );
        expect(signSteps(job)).toBe(nth === 2 ? 1 : 0);
      } finally {
        approver = approveOnce;
        beforeAppend = undefined;
        intercept = forwardJob;
        route = primaryOnly;
        await client.close();
        await leave();
      }
    },
    60_000,
  );

  /** The first delivery of the next job goes to device 1, and no later one. */
  function oneDelivery(): void {
    const seen = seenJobs();
    let taken = false;
    route = (device, push) => {
      if (device !== 1 || taken || seen.has(push.job_id)) return false;
      taken = true;
      return true;
    };
  }

  /** Whether device 1 has sent `nth` records since `from`, and the read that confirms the last one. */
  function readBack(from: number, nth: number): boolean {
    const steps = trail.slice(from).filter(({ device }) => device === 1);
    return steps.filter(({ at }) => at === "append").length === nth && steps.at(-1)?.at === "read";
  }

  test.each([
    ["block", 1],
    ["logout", 2],
  ] as const)(
    "t555: a %s that ends the session while the device reads back its record %i refuses the confirmation of that session at once",
    async (kind, nth) => {
      const other = await ensureBackup();
      const key = clientKey();
      const client = getPublicKey(key);
      await (await bunker(key)).close();
      await rested();
      expect((await current(d1.log)).clients.get(client)?.connected).toBe(true);
      const api = fixture.server.signed(other.key);
      const session = async () =>
        required(
          (await api.request<ClientSessionList>("GET", "/v1/sessions")).sessions.find(
            (row) => row.client_key === client,
          ),
        );
      const { generation } = await session();
      const from = trail.length;
      let ended = false;
      afterRead = async (device) => {
        if (device !== 1 || ended || !readBack(from, nth)) return;
        ended = true;
        // On another device, as the page does it: first the log, then the session.
        const operationId = opId();
        await append(other.log, { kind: "restrict", client, effect: { kind }, operationId });
        await api.request("POST", "/v1/sessions/end", {
          op_id: operationId,
          account_id: accountId,
          client_key: client,
          end: kind,
          expected_generation: generation,
        });
      };
      const seen = seenJobs();
      oneDelivery();
      try {
        const { answer, ms } = await timed(
          rawRequest(key, { method: "connect", params: [userKey] }),
        );
        expect(ended).toBe(true);
        expect(answer).toMatchObject({ error: "permission_changed" });
        expect(ms).toBeLessThan(AT_ONCE_MS);
        expect(await jobOutcome(required(newJobs(seen)[0]))).toMatchObject({ state: "completed" });
        expect((await session()).state).not.toBe("known");
        expect((await current(d1.log)).clients.get(client)?.connected).not.toBe(true);
      } finally {
        afterRead = undefined;
        route = primaryOnly;
      }
    },
    60_000,
  );

  /**
   * The page or another worker of `device` saves a newer log right after the worker saved the one that it goes on with:
   * its `nth` record as read back, or right after the server authorized it for the `nth` time. The server knows nothing of
   * it and accepts the older head, as a server that lies would. `undo` brings the row of the worker back.
   */
  function newerRow(device: Device, point: "read-back" | "authorize", nth: number) {
    const row = [fixture.server.publicOrigin, accountId, device.key.publicKey, "log"];
    const from = trail.length;
    const saved: { at?: number; before?: { head: { seq: number } } } = {};
    const newer = (log: { head: { seq: number } }) => {
      saved.at = trail.length;
      saved.before = log;
      return { ...log, head: { seq: log.head.seq + 1, hash: "ee".repeat(32) } };
    };
    // oxlint-disable-next-line typescript/unbound-method -- called with its own store below
    const { put } = IDBObjectStore.prototype;
    const puts = vi.spyOn(IDBObjectStore.prototype, "put");
    if (point === "read-back")
      puts.mockImplementation(function save(
        this: IDBObjectStore,
        value: { head: { seq: number } },
        key,
      ) {
        const done = put.call(this, value, key);
        if (
          saved.at === undefined &&
          JSON.stringify(key) === JSON.stringify(row) &&
          readBack(from, nth)
        )
          put.call(this, newer(value), key);
        return done;
      });
    let authorized = 0;
    intercept = async (index, post) => {
      const reply = await post.send();
      if (point === "authorize" && index === 1 && stepOf(post.body) === "authorize") {
        authorized += 1;
        if (authorized === nth) {
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the row that the worker saved
          const log = (await rawGet(device.db, STORES.permissionLog, row)) as {
            head: { seq: number };
          };
          await rawPut(device.db, STORES.permissionLog, row, newer(log));
        }
      }
      return reply;
    };
    return {
      saved,
      undo: async () => {
        puts.mockRestore();
        intercept = forwardJob;
        if (saved.before !== undefined)
          await rawPut(device.db, STORES.permissionLog, row, saved.before);
      },
    };
  }

  test.each([
    ["sign_user_event", "read-back", 1],
    ["sign_user_event", "authorize", 1],
    ["sign_user_event", "read-back", 2],
    ["sign_user_event", "authorize", 2],
    ["ecdh_partial", "read-back", 1],
    ["ecdh_partial", "authorize", 1],
    ["ecdh_partial", "read-back", 2],
    // No step between the authorization and the history: only the append itself can stop this one.
    ["get_public_key", "authorize", 1],
  ] as const)(
    "t555: with %s, a newer log saved on this device right after %s %i stops the job, although the server accepts the older one",
    async (effect, point, nth) => {
      const key = clientKey();
      const peer = getPublicKey(generateSecretKey());
      const scope = { signKinds: [1], crypto: [{ method: "nip44_encrypt" as const, peer }] };
      const client = await bunker(key, await page.createBunkerUri(scope));
      await rested();
      expect((await current(d1.log)).clients.get(getPublicKey(key))?.connected).toBe(true);
      const seen = seenJobs();
      oneDelivery();
      const { saved, undo } = newerRow(d1, point, nth);
      try {
        const send = {
          sign_user_event: () => client.signEvent(draft("stopped once")),
          ecdh_partial: () => client.nip44Encrypt(peer, "stopped once"),
          get_public_key: () => client.sendRequest("get_public_key", []),
        };
        const answer = answerOf(send[effect]());
        const job = await nextJob(seen);
        const released = () => jobPosts(job, 1).some(({ action }) => action === "release");
        await expect.poll(released, { timeout: 8_000 }).toBe(true);
        const after = trail.slice(required(saved.at)).filter(({ device }) => device === 1);
        expect(after.map(({ at }) => at).filter((at) => at !== "read")).toEqual(["release"]);
        await undo();
        await takeOver(1, job);
        expect(await answer).toBe("answered without an error");
        if (effect === "sign_user_event") expect(signSteps(job)).toBe(1);
      } finally {
        await undo();
        route = primaryOnly;
        await client.close();
      }
    },
    60_000,
  );

  test("t555: a removal of this device that only its storage knows stops a signature that the user pressed here", async () => {
    approver = holdRequests;
    const client = await bunker();
    const { revoke, leave } = await guest();
    const { device, mailbox, worker } = deviceUnit(GUEST);
    const seen = seenJobs();
    route = (index, push) => index === GUEST && !seen.has(push.job_id);
    try {
      const signing = client.signEvent(draft("pressed on a removed device"));
      void signing.catch(() => {});
      const job = await nextJob(seen);
      await expect.poll(async () => (await jobOutcome(job)).state).toBe("awaiting_approval");
      await expect.poll(() => approvals.some((entry) => entry.job === job)).toBe(true);
      route = () => false;
      intercept = async (index, post) => {
        const reply = await post.send();
        if (index === GUEST && stepOf(post.body) === "authorize")
          await rawPut(
            device.db,
            STORES.permissionLog,
            [fixture.server.publicOrigin, accountId, device.key.publicKey, "revoked"],
            true,
          );
        return reply;
      };
      const ids = { account: accountId, device: device.key.publicKey, job };
      const form = required(await mailbox.read(ids));
      const now = fixture.server.signed().now();
      expect(await mailbox.submit(form, { action: "once" }, now)).toBe(true);
      await worker.resume(accountId, job).catch(() => {});
      const steps = jobPosts(job, GUEST).map(({ step, action }) => step ?? action);
      expect(steps).toContain("authorize");
      expect(steps).not.toContain("sign_user_event");
      expect(steps).not.toContain("complete");
      // The press is in the log, so another device carries it out.
      intercept = forwardJob;
      await deviceUnit(1).worker.resume(accountId, job);
      expect(verifyEvent({ ...(await signing) })).toBe(true);
      expect(signSteps(job)).toBe(1);
    } finally {
      approver = approveOnce;
      intercept = forwardJob;
      route = primaryOnly;
      await client.close();
      await revoke();
      await leave();
    }
  }, 60_000);

  // ───── a press whose claim finds the key budget spent (t559) ─────

  /** The app asks for a signature, and `device` shows the approval. */
  async function asksFor(client: BunkerSigner, device = 1) {
    const seen = seenJobs();
    route = (index, push) => index === device && !seen.has(push.job_id);
    const answer = answerOf(client.signEvent(draft("allowed while the budget is spent")));
    const job = await nextJob(seen);
    // The first notice goes to the other devices.
    const others = [...units.keys()].filter((index) => index !== device);
    await expect
      .poll(
        () => others.every((index) => pushesOf(job, 0).filter((at) => at === index).length > 1),
        { timeout: 15_000 },
      )
      .toBe(true);
    await expect
      .poll(async () => (await jobOutcome(job)).state, { timeout: 15_000 })
      .toBe("awaiting_approval");
    await rested();
    return { job, answer };
  }

  async function press(job: string, choice: SharedSelection, device = 1): Promise<void> {
    const { mailbox, worker, device: own } = deviceUnit(device);
    const row = required(
      await mailbox.read({ account: accountId, device: own.key.publicKey, job }),
      "approval",
    );
    const now = fixture.server.signed().now();
    expect(await mailbox.submit(row, choice, now)).toBe(true);
    await worker.resume(accountId, job);
  }

  /** The user allows the request, the claim is refused, and Rime is closed: from here on only a push wakes `device`. */
  async function pressedInVain(job: string, device = 1): Promise<void> {
    await press(job, { action: "once" }, device);
    expect(claims(job, device).at(-1)).toBe(429);
  }

  const claims = (job: string, device: number) =>
    jobPosts(job, device)
      .filter(({ action }) => action === "claim")
      .map(({ status }) => status);

  /** Spends the budget for a little longer than the 15 seconds that lie between two notices. */
  function spendBudget(): number {
    const until = Math.floor(Date.now() / 1000) + 16;
    fixture.server.spendEcdhBudget(d1.key.publicKey, until);
    return until;
  }

  const pushesOf = (job: string, from: number) =>
    arrivals
      .slice(from)
      .filter(({ push }) => push.job_id === job)
      .map(({ device }) => device)
      .toSorted((a, b) => a - b);

  test("t559: a press that found no budget is carried out later with Rime closed, unless the log then says no", async () => {
    const backup = await ensureBackup();
    approver = holdRequests;
    const keys = Array.from({ length: 5 }, () => clientKey());
    const clients: BunkerSigner[] = [];
    const waits: Awaited<ReturnType<typeof asksFor>>[] = [];
    try {
      for (const key of keys) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each URI ends the one before it
        const client = await bunker(key);
        clients.push(client);
        // oxlint-disable-next-line eslint/no-await-in-loop -- one request after the other
        waits.push(await asksFor(client));
      }
      // The devices get their pushes only once the log says no to some of the requests.
      route = () => false;
      const from = arrivals.length;
      const until = spendBudget();
      for (const { job } of waits) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the user presses one after the other
        await pressedInVain(job);
      }
      const [plain, both, ...denied] = waits;
      const narrowed = required(waits[4]).job;
      // The other device finds this press in the log, and is refused as well.
      const shared = required(both).job;
      await deviceUnit(2).worker.resume(accountId, shared);
      expect(claims(shared, 2)).toEqual([429]);
      for (const [index, kind] of (["block", "logout", "revoke"] as const).entries()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one record after the other
        await append(backup.log, {
          kind: "restrict",
          client: getPublicKey(required(keys[index + 2])),
          effect: { kind },
          operationId: opId(),
        });
      }
      const shown = notices.length;
      route = (_device, push) => waits.some(({ job }) => job === push.job_id);
      // On a slow machine the budget can be free by now, and the server sends each of these pushes only once.
      const early = arrivals.slice(from).filter(({ device, push }) => route(device, push));
      await Promise.all(early.map(({ device, push }) => handle(device, push)));

      expect(await required(plain).answer).toBe("answered without an error");
      expect(await required(both).answer).toBe("answered without an error");
      expect(await required(denied[0]).answer).toBe("blocked");
      expect(await required(denied[1]).answer).toBe("not_connected");
      expect(Math.floor(Date.now() / 1000)).toBeGreaterThanOrEqual(until);
      // The app lost rights after the user was asked. So the press counts no more, and the user is asked again.
      const wait = () => jobOutcome(narrowed);
      await expect
        .poll(async () => (await wait()).approval?.fence, { timeout: 15_000 })
        .toBeGreaterThan(1);
      await rested();
      await press(narrowed, { action: "deny" });
      expect(await required(denied[2]).answer).toBe("approval_denied");

      await delay(2000);
      const signed = waits.map(({ job }) => signSteps(job));
      expect(signed.slice(2)).toEqual([0, 0, 0]);
      expect(Math.max(...signed)).toBe(1);
      // One push for the one claim. Only a disk so slow that the lease of that claim runs out brings another of both.
      const [, refusedAt, ...retries] = claims(required(plain).job, 1);
      expect(refusedAt).toBe(429);
      expect(pushesOf(required(plain).job, from).length).toBeLessThanOrEqual(retries.length);
      // One more notice for the press, and it asks for nothing.
      const said = notices.slice(shown);
      expect(said.filter(({ tag }) => tag.includes(required(plain).job))).toEqual([]);
      expect(said.map(({ body }) => body)).toContain("判断を反映しました");
    } finally {
      approver = approveOnce;
      route = primaryOnly;
      await Promise.all(clients.map((client) => client.close()));
    }
  }, 90_000);

  test("t559: with Rime open meanwhile the press is carried out once, and asking again and again brings no more pushes", async () => {
    approver = holdRequests;
    const client = await bunker();
    let open: ReturnType<typeof setInterval> | undefined;
    try {
      const { job, answer } = await asksFor(client);
      const from = arrivals.length;
      spendBudget();
      await pressedInVain(job);
      open = setInterval(() => void deviceUnit(1).worker.tick(accountId), 1000);
      expect(await answer).toBe("answered without an error");
      await rested();
      await delay(2000);
      expect(claims(job, 1).filter((status) => status === 429).length).toBeGreaterThan(5);
      expect(signSteps(job)).toBe(1);
      expect(pushesOf(job, from).length).toBeLessThanOrEqual(1);
    } finally {
      clearInterval(open);
      approver = approveOnce;
      route = primaryOnly;
      await client.close();
    }
  }, 60_000);

  test("t559: a device removed after such a press is not woken, and another device asks the user again", async () => {
    approver = holdRequests;
    const client = await bunker();
    const { revoke, leave } = await guest();
    try {
      const { job, answer } = await asksFor(client, GUEST);
      const from = arrivals.length;
      const until = spendBudget();
      await pressedInVain(job, GUEST);
      route = () => false;
      await revoke();
      await delay((until + 3) * 1000 - Date.now());
      expect(pushesOf(job, from)).toEqual([]);
      expect((await jobOutcome(job)).state).toBe("awaiting_approval");
      // The new epoch of the log wakes the remaining device.
      await deviceUnit(1).worker.tick(accountId);
      await press(job, { action: "deny" });
      expect(await answer).toBe("approval_denied");
      expect(signSteps(job)).toBe(0);
    } finally {
      approver = approveOnce;
      route = primaryOnly;
      await client.close();
      await leave();
    }
  }, 60_000);

  test("L79 (A): with the server row still known, a logged block and narrowing stop a new job on the other device before A signs", async () => {
    const backup = await ensureBackup();
    const key = clientKey();
    const clientPublic = getPublicKey(key);
    const client = await bunker(key);
    try {
      expect(verifyEvent({ ...(await client.signEvent(draft("before the block"))) })).toBe(true);
      await append(d1.log, {
        kind: "restrict",
        client: clientPublic,
        effect: { kind: "block" },
        operationId: opId(),
      });
      const { sessions } = await fixture.server
        .signed(backup.key)
        .request<ClientSessionList>("GET", "/v1/sessions");
      expect(sessions.find((row) => row.client_key === clientPublic)?.state).toBe("known");
      route = (device) => device === 2;
      const seen = seenJobs();
      await expect(client.signEvent(draft("after the logged block"))).rejects.toThrow("blocked");
      const job = required(newJobs(seen)[0], "blocked job");
      expect(jobPosts(job, 2).length).toBeGreaterThan(0);
      expect(signSteps(job)).toBe(0);
      expect((await jobOutcome(job)).user_signature).toBeUndefined();
    } finally {
      route = primaryOnly;
      await client.close();
    }
  });

  /** Device `index` takes over a job whose lease ended: a wait resumes from its tick, an open job is delivered. */
  async function retake(index: number, job: string): Promise<void> {
    const { state, approval } = await jobOutcome(job);
    if (state === "awaiting_approval") await carryOut(index, job, approval?.fence);
    else await takeOver(index, job);
  }

  /**
   * A `complete` held past the 10 s shared lease is refused (409) and the job returns to its wait or
   * queue (the 4.4.5.2 confirm point); the SW's tick or a new delivery resumes it on device 1.
   */
  async function finishOnPrimary(job: string): Promise<void> {
    await expect
      .poll(async () => (await jobOutcome(job)).lease_expires_at, { timeout: 15_000 })
      .toBeUndefined();
    const state = (await jobOutcome(job)).state;
    process.stdout.write(`held complete of ${job.slice(0, 8)}: ${state}\n`);
    // An approval wait resumes from the tick; an open job is delivered again.
    if (state === "awaiting_approval") await deviceUnit(1).worker.resume(accountId, job);
    else if (state === "open") await takeOver(1, job);
    expect((await jobOutcome(job)).state).toBe("completed");
  }

  /**
   * Sends a request that device 2 alone decides and completes; resolves to the client's error text. One that is not
   * `announced` gets no push from the server and is handed to the device here.
   */
  async function decidedElsewhere(
    request: () => Promise<unknown>,
    announced = true,
  ): Promise<{ answer: Promise<string> }> {
    route = (device) => device === 2;
    const seen = seenJobs();
    const published = vi.spyOn(pool, "publish");
    const answer = request().then(
      () => "signed",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    const own = jobOf(accountId, required(published.mock.lastCall, "request")[1].id);
    published.mockRestore();
    const job = announced ? await nextJob(seen) : own;
    if (!announced) {
      await expect.poll(async () => (await jobOutcome(job)).state).toBe("open");
      const deadline = fixture.server.signed().now() + 60;
      await handle(2, { type: "job", job_id: job, account_id: accountId, deadline });
      expect(newJobs(seen)).toEqual([]);
    }
    await expect
      .poll(
        () =>
          jobPosts(job, 2).some(({ action, status }) => action === "complete" && status === 200),
        {
          timeout: 10_000,
        },
      )
      .toBe(true);
    expect(signSteps(job)).toBe(0);
    route = primaryOnly;
    return { answer };
  }

  test("provisional_connect_cannot_authorize and logout_applies_before_ack", async () => {
    await ensureBackup();
    const client = await bunkerSession(clientKey(), await bunkerUri());
    const connecting = pausedComplete(seenJobs());
    let logout = pausedComplete(seenJobs());
    try {
      intercept = connecting.intercept;
      const connected = client.connect();
      void connected.catch(() => {});
      await connecting.paused;
      // The connect decision is in the log but its response is not complete. The server wakes no device for the
      // next request yet, and one that works on it all the same decides it as not connected.
      const early = await decidedElsewhere(() => client.signEvent(draft()), false);
      connecting.resume();
      await finishOnPrimary(await connecting.paused);
      await connected;
      await expect(early.answer).resolves.toBe("not_connected");
      expect(verifyEvent({ ...(await client.signEvent(draft("after connect"))) })).toBe(true);

      logout = pausedComplete(seenJobs());
      intercept = logout.intercept;
      const ended = client.sendRequest("logout", []);
      void ended.catch(() => {});
      await logout.paused;
      const late = await decidedElsewhere(() => client.signEvent(draft()));
      logout.resume();
      await finishOnPrimary(await logout.paused);
      await expect(ended).resolves.toBe("ack");
      await expect(late.answer).resolves.toBe("not_connected");
    } finally {
      connecting.resume();
      logout.resume();
      intercept = forwardJob;
      route = primaryOnly;
      await client.close();
    }
  }, 40_000);

  test("a reconnect completing after a logged logout cannot restore grants", async () => {
    const key = clientKey();
    const clientPublic = getPublicKey(key);
    const client = await bunker(key);
    const reconnect = pausedComplete(seenJobs());
    try {
      intercept = reconnect.intercept;
      const reply = client.sendRequest("connect", [signerKey]).then(
        (result) => result,
        (error: unknown) => (error instanceof Error ? `error:${error.message}` : "error"),
      );
      const job = await reconnect.paused;
      await append(d1.log, {
        kind: "restrict",
        client: clientPublic,
        effect: { kind: "logout" },
        operationId: opId(),
      });
      reconnect.resume();
      const answer = await reply;
      const result = await jobOutcome(job);
      process.stdout.write(
        `shared reconnect after a logged logout: ${JSON.stringify({ answer, state: result.state, session_applied: result.session_applied })}\n`,
      );
      expect(result.session_applied).not.toBe(true);
      expect((await current(d1.log)).clients.get(clientPublic)?.connected).toBe(false);
      intercept = forwardJob;
      await expect(client.signEvent(draft())).rejects.toThrow("not_connected");
    } finally {
      reconnect.resume();
      intercept = forwardJob;
      await client.close();
    }
  }, 40_000);

  test("a kit-recovered browser signs an existing client's request with its new B pair", async () => {
    const client = await bunker();
    try {
      const saved = await createKit(fixture.server, d1);
      try {
        const { completed, web, id, browser } = await recover(fixture.server, saved.file);
        browser.free();
        cleanups.push(() => {
          web.close();
        });
        expect(completed).toBe(true);
        const key = await openCurrentDevice(fixture.wasm, web);
        cleanups.push(() => {
          key.free();
        });
        const identity = required(
          await loadPairingIdentity(web, fixture.server.publicOrigin, id),
          "recovered identity",
        );
        const roster = await devices(fixture.server.signed(key));
        const signerPair = (deviceKey: string) =>
          rosterDevice(roster, deviceKey)?.pairs.find(({ purpose }) => purpose === "signer")
            ?.pair_id;
        const newPair = required(signerPair(id), "new B pair");
        expect(newPair).toBe(identity.signer.pairId);
        expect([signerPair(d1.key.publicKey), signerPair(saved.key)]).not.toContain(newPair);
        expect(roster.signer_key).toBe(signerKey);
        expect(rosterDevice(roster, saved.key)?.state).toBe("revoked");
        const log = openPermissionLog({
          wasm: await wasmForSync(),
          api: fixture.server.signed(key),
          db: web,
          key,
          accountId: identity.accountId,
          anchor: identity.anchor,
        });
        await addDevice(3, { key, db: web, anchor: identity.anchor, log, reopen: () => log });
        const claimed: string[] = [];
        intercept = async (device, post) => {
          const reply = await post.send();
          if (device === 3 && post.action === "claim" && reply.ok) {
            // oxlint-disable-next-line typescript/no-unsafe-assignment -- genuine server JobClaim
            const { signer_pair }: JobClaim = await reply.clone().json();
            claimed.push(signer_pair);
          }
          return reply;
        };
        route = (device) => device === 3;
        const event = await client.signEvent(draft("after kit recovery"));
        expect(verifyEvent({ ...event })).toBe(true);
        expect(event.pubkey).toBe(userKey);
        expect(claimed.length).toBeGreaterThan(0);
        expect(new Set(claimed)).toEqual(new Set([newPair]));
      } finally {
        saved.file.fill(0);
      }
    } finally {
      intercept = forwardJob;
      route = primaryOnly;
      await client.close();
    }
  }, 60_000);

  test("republish_rejects_different_client: another C's selected response is refused by the server's republish check", async () => {
    // #77 #28. C1 has a completed, selected response E1.
    const first = await bunker();
    let selected: string;
    try {
      const seen = seenJobs();
      await first.signEvent(draft("the selected response of C1"));
      const job = signJob(seen);
      selected = required((await jobOutcome(job)).response_event_id, "C1 response");
    } finally {
      await first.close();
    }
    // C2's job holds a valid shared binding and authorization at `complete`. From that lease, a
    // republish of E1 must fail in the server's check (store/jobs/shared.rs `check_job_republish`).
    const key = clientKey();
    const second = await bunker(key);
    const refused: unknown[] = [];
    let attempted: string | undefined;
    intercept = async (device, post) => {
      if (device === 1 && post.action === "complete" && attempted === undefined) {
        const body = isRecord(post.body) ? post.body : {};
        attempted = post.id;
        refused.push(
          await fixture.server
            .signed(d1.key)
            .request("POST", `/v1/jobs/${post.id}/steps`, {
              step: "republish",
              lease: body["lease"],
              response_event_id: selected,
            })
            .then(
              (reply: unknown) => ({ accepted: reply }),
              (error: unknown) => error,
            ),
        );
      }
      return post.send();
    };
    try {
      await expect(second.ping()).resolves.toBeUndefined();
    } finally {
      intercept = forwardJob;
      await second.close();
    }
    const job = required(attempted, "C2 job");
    expect(refused).toEqual([expect.objectContaining({ code: "conflict", status: 409 })]);
    // The refusal did not republish or complete anything: C2's own response is the only one.
    const result = await jobOutcome(job);
    expect(result).toMatchObject({ state: "completed" });
    expect(result.response_event_id).not.toBe(selected);
    expect(
      jobPosts(job).filter(({ action, status }) => action === "complete" && status === 200),
    ).toHaveLength(1);
    expect(repliesTo(key).some(({ event }) => event === selected)).toBe(false);
  });

  test("unsupported methods are answered after a verified decision (nostr-tools and rust-nostr)", async () => {
    const client = await bunker();
    try {
      await expect(client.sendRequest("unsupported_method", [])).rejects.toThrow("unsupported");
    } finally {
      await client.close();
    }
    const key = await rustConnected();
    const id = opId();
    const { run } = rust(
      "rust unsupported method",
      "request",
      [fixture.builtin, userKey, signerKey, id, "unsupported_method", "[]", "30"],
      key,
    );
    expect(JSON.parse(await run.next())).toMatchObject({ sent: id });
    expect(JSON.parse(await run.next())).toMatchObject({ id, error: "unsupported" });
    expect(await run.done).toBe(true);
  });

  test("revoked_device_cannot_claim_or_read_generation; the remaining device answers both clients", async () => {
    const backup = await ensureBackup();
    const key = clientKey();
    const client = await bunker(key);
    await client.close();
    const rustKey = await rustConnected();
    await deviceUnit(2).disconnect();
    const secondApi = fixture.server.signed(backup.key);
    await revokeDevice(fixture.server.signed(d1.key), backup.key.publicKey);
    await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
    expect((await backup.log.catchUp()).result).toBe("unavailable");
    route = () => false;
    try {
      const seen = seenJobs();
      await sendNip46(key, { id: opId(), method: "ping", params: [] });
      const job = await nextJob(seen);
      await expect(
        secondApi.request<JobClaim>("POST", `/v1/jobs/${job}/claim`, {}),
      ).rejects.toMatchObject({ code: "forbidden" });
      await takeOver(1, job);
      expect(await jobOutcome(job)).toMatchObject({ state: "completed" });
      await expect(secondApi.request("GET", "/v1/sync/records/after/0")).rejects.toMatchObject({
        code: "forbidden",
        status: 403,
      });
      await expect(secondApi.request("GET", "/v1/sync/keys/self")).rejects.toMatchObject({
        code: "forbidden",
      });

      // rust-nostr: the same refusal for the revoked device, and the remaining device answers.
      const rustSeen = seenJobs();
      const id = opId();
      const { run } = rust(
        "rust after revocation",
        "request",
        [fixture.builtin, userKey, signerKey, id, "ping", "[]", "30"],
        rustKey,
      );
      expect(JSON.parse(await run.next())).toMatchObject({ sent: id });
      const rustJob = await nextJob(rustSeen);
      await expect(
        secondApi.request<JobClaim>("POST", `/v1/jobs/${rustJob}/claim`, {}),
      ).rejects.toMatchObject({ code: "forbidden" });
      await takeOver(1, rustJob);
      expect(JSON.parse(await run.next())).toMatchObject({ id, result: "pong" });
      expect(await run.done).toBe(true);
    } finally {
      route = primaryOnly;
    }
    expect(fixture.push.errors).toEqual([]);
  }, 60_000);

  test("Q-a: no response carried auth_url, and nostr-tools never opened an auth URL", () => {
    expect(wire.length).toBeGreaterThan(0);
    expect(wire.filter(({ result }) => result === "auth_url")).toEqual([]);
    expect(authUrls).toEqual([]);
    process.stdout.write(
      `C2 shared wire: ${wire.length} responses, ${new Set(wire.map(({ client }) => client)).size} clients, ${approvals.length} approval decisions, ${posts.length} job POSTs\n`,
    );
  });
});

describe.skipIf(!e2eEnabled)("development Relay CA (shared)", () => {
  test("the default trust does not accept the fixture CA even for an allowlisted loopback", async () => {
    const fixture = await launchSignerFixture(false);
    vi.stubGlobal("navigator", { locks: new SharedLocks() });
    const d1 = await owner(fixture.server, 0);
    try {
      const api = fixture.server.signed(d1.key);
      const { user_key: userKey, signer_key: signerKey } = await devices(api);
      await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
      const ref = await observeCurrentDevice(d1.db, fixture.server.publicOrigin, {
        key: d1.key.publicKey,
        account: d1.account,
      });
      const signer = new Signer({
        api,
        accountId: d1.account,
        userKey,
        signerKey,
        db: d1.db,
        log: d1.log,
        wasm: fixture.wasm,
        ...(ref === undefined ? {} : { current: ref }),
      });
      const uri = createNostrConnectURI({
        clientPubkey: getPublicKey(generateSecretKey()),
        relays: [fixture.external],
        secret: opId(),
      });
      const status = await signer.sharedOutbound.connect(uri, "minimal");
      expect(status.kind).not.toBe("completed");
      process.stdout.write(`shared outbound to an untrusted relay: ${status.kind}\n`);
    } finally {
      dispose(d1);
      await fixture.server.close();
      vi.unstubAllGlobals();
    }
  }, 30_000);
});

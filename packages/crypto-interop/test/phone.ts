// oxlint-disable import/max-dependencies, eslint/max-lines-per-function -- one phone and one app against one real server
/* A phone's Service Worker with its push subscription, and an app connected to it, against the real server. */
import { setTimeout as delay } from "node:timers/promises";
import { BunkerSigner, parseBunkerInput } from "nostr-tools/nip46";
import { generateSecretKey } from "nostr-tools/pure";

import { devices } from "../../../apps/web/src/lib/account/index.ts";
import { Signer } from "../../../apps/web/src/lib/signer/index.ts";
import { Jobs } from "../../../apps/web/src/lib/signer/jobs.ts";
import type { StageNotifier } from "../../../apps/web/src/lib/signer/stage.ts";
import { expandTemplate } from "../../../apps/web/src/lib/signer/templates.ts";
import {
  type Connection,
  fenceJob,
  observeCurrentDevice,
} from "../../../apps/web/src/lib/storage/index.ts";
import {
  dispose,
  owner,
  rotate,
  rotationVersion,
} from "../../../apps/web/src/lib/sync/integration-support.ts";
import { openPermissionLog } from "../../../apps/web/src/lib/sync/index.ts";
import { wasmForSync } from "../../../apps/web/src/lib/sync/signed-record-support.ts";
import { ServerClock } from "../../../apps/web/src/lib/worker/clock.ts";
import { ClockedApi } from "../../../apps/web/src/lib/worker/clocked-api.ts";
import { SharedLocks } from "../../../apps/web/src/lib/worker/handoff-e2e-locks.ts";
import { NotificationCleanup } from "../../../apps/web/src/lib/worker/notification-cleanup.ts";
import { parsePushMessage } from "../../../apps/web/src/lib/worker/payload.ts";
import { SharedMailbox } from "../../../apps/web/src/lib/worker/shared-mailbox.ts";
import { SharedWorker } from "../../../apps/web/src/lib/worker/shared-worker.ts";
import { gatedFetch } from "../../../apps/web/src/lib/worker/transport.ts";
import type { launchSignerFixture } from "./signer-fixture.ts";

type Fixture = Awaited<ReturnType<typeof launchSignerFixture>>;

interface Hooks {
  /** Which account of the fixture. By default the first. */
  account?: number;
  /** How long the app waits for one answer. */
  timeout: number;
  /** The user was asked about a request with this method and presses 「今回だけ許可」 right after this returns. */
  pressing: (method: string, summary?: string) => void;
  /** Sees every push for a job. The worker gets it when this is done. */
  pushed?: (job: string) => void | Promise<void>;
  /** The worker that takes the push for this job, if it is not the usual one. */
  worker?: (phone: Phone, job: string) => Promise<ReturnType<typeof startWorker> | null>;
  /** Where the browser of the phone keeps its databases. By default a new place. */
  storage?: Parameters<typeof owner>[2];
  /** Sees every request of the worker before it is sent. */
  transport?: typeof fetch;
  /** The app moves to this relay after it connected. By default it stays on the relay of the server. */
  relay?: string;
}

/** What the workers of one phone share, and what one of them has for itself. */
interface Phone {
  device: Awaited<ReturnType<typeof owner>>;
  keys: { user_key: string; signer_key: string };
  locks: SharedLocks;
  wasm: Awaited<ReturnType<typeof wasmForSync>>;
  relayCandidates: () => string[];
}

interface Own {
  db?: Connection;
  transport?: typeof fetch;
  /** How many seconds the clock of this worker is ahead of the server's. */
  ahead?: number;
  stage?: StageNotifier;
}

/** One Service Worker of the phone. */
export function startWorker(
  { server, wasm, api: protocol }: Fixture,
  { device, keys, locks, wasm: syncWasm, relayCandidates }: Phone,
  { db = device.db, transport = fetch, ahead = 0, stage }: Own = {},
) {
  const clock = new (class extends ServerClock {
    override now() {
      return super.now() + ahead;
    }
  })();
  const identity = { key: device.key.publicKey, account: device.account };
  // The notices can be closed, and the clean-up is wired as in `service-worker/main.ts`.
  const notifier = new NotificationCleanup(
    shade(),
    memoryCaches(),
    server.publicOrigin,
    true,
    undefined,
    (tag) => worker.noticeClosed(tag),
  );
  const worker: SharedWorker = new SharedWorker({
    db,
    origin: server.publicOrigin,
    locks,
    notifier,
    syncClock: () => Promise.resolve(true),
    changed: () => Promise.resolve(),
    open: async (signal, releaseSignal, release, writer) => {
      const current = await observeCurrentDevice(db, server.publicOrigin, identity, signal);
      if (
        current === undefined ||
        (writer !== undefined && !(await fenceJob(db, writer, current, signal)))
      )
        return null;
      const held = writer === undefined ? {} : { jobWriter: writer };
      const api = new ClockedApi(
        clock,
        server.publicOrigin,
        protocol === 1 ? 1 : 2,
        device.key,
        gatedFetch(signal, releaseSignal, transport, release),
        server.address,
      );
      const log = openPermissionLog({
        wasm: syncWasm,
        api,
        db,
        accountId: device.account,
        signerKey: keys.signer_key,
        key: device.key,
        anchor: device.anchor,
        signal,
        current,
        ...held,
      });
      const signer = new Signer({
        accountId: device.account,
        userKey: keys.user_key,
        signerKey: keys.signer_key,
        db,
        relayCandidates,
        api,
        wasm,
        log,
        ...held,
        ...(stage === undefined ? {} : { stage }),
      });
      return {
        account: device.account,
        device: device.key.publicKey,
        jobs: new Jobs(api),
        log,
        current,
        ...(writer === undefined ? {} : { writer }),
        run: (outcome) => signer.handleShared(outcome),
        close() {},
      };
    },
  });
  return { worker, notifier };
}

/** The caller has made the fixture's CA trusted and `navigator.locks` available. */
export async function connectPhone(fixture: Fixture, hooks: Hooks) {
  const { server } = fixture;
  const device = await owner(server, hooks.account ?? 0, hooks.storage);
  await rotate(device.log, await rotationVersion(device.log, device.key.publicKey));
  const keys = await devices(server.signed(device.key));
  const phone: Phone = {
    device,
    keys,
    locks: new SharedLocks(),
    wasm: await wasmForSync(),
    relayCandidates: () => (hooks.relay === undefined ? [] : [hooks.relay]),
  };
  const only = startWorker(
    fixture,
    phone,
    hooks.transport === undefined ? {} : { transport: hooks.transport },
  );

  const mailbox = new SharedMailbox(device.db);
  const decided = new Set<string>();
  const disconnect = await fixture.push.subscribe(server.signed(device.key), async (value) => {
    const push = parsePushMessage(value);
    if (push?.type !== "job") return;
    await hooks.pushed?.(push.job_id);
    const { worker, notifier } = (await hooks.worker?.(phone, push.job_id)) ?? only;
    void notifier.collect();
    await worker.push(push);
    await worker.cleanup();
    await notifier.collect();
    const row = await mailbox.read({
      account: device.account,
      device: device.key.publicKey,
      job: push.job_id,
    });
    if (row === undefined || decided.has(`${push.job_id}:${row.fence}`)) return;
    decided.add(`${push.job_id}:${row.fence}`);
    hooks.pressing(row.display.method, row.display.summary);
    // The page hands the saved choice to the worker once and is closed.
    if (await mailbox.submit(row, { action: "once" }, server.signed().now()))
      await worker.resume(device.account, push.job_id);
  });
  // The real server refreshes its local signer watch on its one-second tick.
  await delay(1100);

  const current = await observeCurrentDevice(device.db, server.publicOrigin, {
    key: device.key.publicKey,
    account: device.account,
  });
  const page = new Signer({
    accountId: device.account,
    userKey: keys.user_key,
    signerKey: keys.signer_key,
    db: device.db,
    relayCandidates: phone.relayCandidates,
    api: server.signed(device.key),
    wasm: fixture.wasm,
    log: device.log,
    ...(current === undefined ? {} : { current }),
  });
  const connect = async () => {
    const uri = await page.createBunkerUri(expandTemplate("broad", null));
    const pointer = await parseBunkerInput(uri);
    if (pointer === null) throw new Error("Unreadable bunker URI");
    const key = generateSecretKey();
    const app = BunkerSigner.fromBunker(key, pointer, { timeout: hooks.timeout });
    await app.connect();
    return { app, key };
  };
  const { app, key: appKey } = await connect();
  if (hooks.relay !== undefined && !(await app.switchRelays()))
    throw new Error("The app could not move to its relay");
  return {
    app,
    appKey,
    /** The Rime app on the phone. */
    page,
    /** Connects one more app. The caller closes it. */
    connect,
    device,
    signerKey: keys.signer_key,
    async close(): Promise<void> {
      await app.close();
      await disconnect();
      dispose(device);
    },
  };
}

/** The notices on the phone: one for each tag, until it is closed. */
function shade(): ConstructorParameters<typeof NotificationCleanup>[0] {
  type Notice = Pick<Notification, "close" | "data" | "tag">;
  const shown = new Map<string, Notice>();
  return {
    getNotifications: (filter) =>
      Promise.resolve(
        [...shown.values()].filter(({ tag }) => filter?.tag === undefined || tag === filter.tag),
      ),
    showNotification: (_title, options) => {
      const data: unknown = options?.data;
      const tag = options?.tag ?? "";
      const notice: Notice = {
        data,
        tag,
        close() {
          if (shown.get(tag) === notice) shown.delete(tag);
        },
      };
      shown.set(tag, notice);
      return Promise.resolve();
    },
  };
}

/** The worker's notification journal lives in the Cache API, which Node does not have. */
function memoryCaches(): ConstructorParameters<typeof NotificationCleanup>[1] {
  const journal = new Map<string, Response>();
  return {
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
  };
}

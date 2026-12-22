// oxlint-disable import/max-dependencies, eslint/max-lines-per-function -- one phone and one app against one real server
/*
 * A server whose disk needs long for every sync still answers within the time an app
 * waits, and carries out an approval whose page was closed right after the press.
 */
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import { BunkerSigner, parseBunkerInput } from "nostr-tools/nip46";
import { generateSecretKey, verifyEvent } from "nostr-tools/pure";
import { afterAll, beforeAll, describe, expect, test, vi } from "vite-plus/test";

import { devices } from "../../../apps/web/src/lib/account/index.ts";
import { Signer } from "../../../apps/web/src/lib/signer/index.ts";
import { Jobs } from "../../../apps/web/src/lib/signer/jobs.ts";
import { expandTemplate } from "../../../apps/web/src/lib/signer/templates.ts";
import { fenceJob, observeCurrentDevice } from "../../../apps/web/src/lib/storage/index.ts";
import {
  dispose,
  owner,
  rotate,
  rotationVersion,
} from "../../../apps/web/src/lib/sync/integration-support.ts";
import { openPermissionLog } from "../../../apps/web/src/lib/sync/index.ts";
import { wasmForSync } from "../../../apps/web/src/lib/sync/signed-record-support.ts";
import { SharedLocks } from "../../../apps/web/src/lib/worker/handoff-e2e-locks.ts";
import { NotificationCleanup } from "../../../apps/web/src/lib/worker/notification-cleanup.ts";
import { parsePushMessage } from "../../../apps/web/src/lib/worker/payload.ts";
import { SharedMailbox } from "../../../apps/web/src/lib/worker/shared-mailbox.ts";
import { SharedWorker } from "../../../apps/web/src/lib/worker/shared-worker.ts";
import { gatedFetch } from "../../../apps/web/src/lib/worker/transport.ts";
import { e2eEnabled, launchSignerFixture } from "./signer-fixture.ts";

/** What every sync of the server's databases takes, in milliseconds. A lease (10 s) is enough for it. */
const SYNC = 200;
/** With this delay the first lease of a pressed approval runs out before the approval is carried out. */
const LEASE_LOST_SYNC = 300;
/** An automatic answer takes about 40 syncs. If it takes less time than this many, nothing was slowed. */
const SLOWED_SYNCS = 20;
/** How long an app waits for one answer. */
const APP_WAIT = 30_000;
/** An approval has 300 seconds. A pressed one must not need nearly that long. */
const PRESSED = 120_000;

type Fixture = Awaited<ReturnType<typeof launchSignerFixture>>;

// The slow disk is a preloaded library, which only the Linux loader takes this way.
describe.skipIf(!e2eEnabled || process.platform !== "linux")("a server with slow storage", () => {
  let fixture: Fixture;
  let device: Awaited<ReturnType<typeof owner>>;
  let app: BunkerSigner;
  let disconnect: () => Promise<void>;
  const trusted = getCACertificates("default");
  /** Every wait the user was asked about, as `method`. */
  const asked: string[] = [];
  /** The delay from the moment the user presses, before the choice is saved. */
  let fromPress = 0;

  beforeAll(async () => {
    fixture = await launchSignerFixture(true, "shared", true);
    setDefaultCACertificates([...trusted, fixture.ca]);
    vi.stubGlobal("navigator", { locks: new SharedLocks() });
    const { server } = fixture;
    device = await owner(server, 0);
    await rotate(device.log, await rotationVersion(device.log, device.key.publicKey));
    const keys = await devices(server.signed(device.key));
    const account = {
      accountId: device.account,
      userKey: keys.user_key,
      signerKey: keys.signer_key,
      db: device.db,
    };
    const identity = { key: device.key.publicKey, account: device.account };
    const worker = new SharedWorker({
      db: device.db,
      origin: server.publicOrigin,
      locks: new SharedLocks(),
      notifier: new NotificationCleanup(
        { getNotifications: () => Promise.resolve([]), showNotification: () => Promise.resolve() },
        memoryCaches(),
        server.publicOrigin,
      ),
      syncClock: () => Promise.resolve(true),
      changed: () => Promise.resolve(),
      open: async (signal, releaseSignal, release, writer) => {
        const current = await observeCurrentDevice(
          device.db,
          server.publicOrigin,
          identity,
          signal,
        );
        if (
          current === undefined ||
          (writer !== undefined && !(await fenceJob(device.db, writer, current, signal)))
        )
          return null;
        const held = writer === undefined ? {} : { jobWriter: writer };
        const api = server.signed(device.key, gatedFetch(signal, releaseSignal, fetch, release));
        const log = openPermissionLog({
          wasm: await wasmForSync(),
          api,
          db: device.db,
          accountId: device.account,
          signerKey: account.signerKey,
          key: device.key,
          anchor: device.anchor,
          signal,
          current,
          ...held,
        });
        const signer = new Signer({ ...account, api, wasm: fixture.wasm, log, ...held });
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

    const mailbox = new SharedMailbox(device.db);
    const decided = new Set<string>();
    disconnect = await fixture.push.subscribe(server.signed(device.key), async (value) => {
      const push = parsePushMessage(value);
      if (push?.type !== "job") return;
      await worker.push(push);
      const row = await mailbox.read({
        account: device.account,
        device: device.key.publicKey,
        job: push.job_id,
      });
      if (row === undefined || decided.has(`${push.job_id}:${row.fence}`)) return;
      decided.add(`${push.job_id}:${row.fence}`);
      asked.push(row.display.method);
      fixture.slowSync(fromPress);
      // The page hands the saved choice to the worker once and is closed.
      if (await mailbox.submit(row, { action: "once" }, server.signed().now()))
        await worker.resume(device.account, push.job_id);
    });
    // The real server refreshes its local signer watch on its one-second tick.
    await delay(1100);

    const current = await observeCurrentDevice(device.db, server.publicOrigin, identity);
    const page = new Signer({
      ...account,
      api: server.signed(device.key),
      wasm: fixture.wasm,
      log: device.log,
      ...(current === undefined ? {} : { current }),
    });
    const pointer = await parseBunkerInput(
      await page.createBunkerUri(expandTemplate("broad", null)),
    );
    if (pointer === null) throw new Error("Unreadable bunker URI");
    app = BunkerSigner.fromBunker(generateSecretKey(), pointer, { timeout: PRESSED });
    await app.connect();
  }, 60_000);

  afterAll(async () => {
    fixture?.slowSync(0);
    await app?.close();
    await disconnect?.();
    await fixture?.server.close();
    if (device !== undefined) dispose(device);
    vi.unstubAllGlobals();
    setDefaultCACertificates(trusted);
  });

  /** Signs an event of `kind` and returns how long the app waited. */
  async function sign(kind: number): Promise<number> {
    const draft = { kind, created_at: Math.floor(Date.now() / 1000), content: "slow", tags: [] };
    const start = performance.now();
    const event = await app.signEvent(draft);
    const waited = performance.now() - start;
    expect(verifyEvent(event)).toBe(true);
    expect(event).toMatchObject(draft);
    return waited;
  }

  test(
    "answers a request within the time an app waits",
    async () => {
      fixture.slowSync(SYNC);
      asked.length = 0;
      const waited = await sign(1);
      expect(waited).toBeGreaterThan(SLOWED_SYNCS * SYNC);
      expect(waited).toBeLessThan(APP_WAIT);
      expect(asked).toEqual([]);
    },
    PRESSED + 10_000,
  );

  test(
    "carries out an approval whose page was closed after the press",
    async () => {
      fixture.slowSync(0);
      asked.length = 0;
      fromPress = LEASE_LOST_SYNC;
      await sign(0);
      // The first lease runs out. Only the repeated push wakes the device again, and it never asks twice.
      expect(asked).toEqual(["sign_event"]);
    },
    PRESSED + 10_000,
  );
});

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

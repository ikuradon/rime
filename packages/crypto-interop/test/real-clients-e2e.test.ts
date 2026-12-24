// oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function -- three client libraries share one live server and device
// oxlint-disable vitest/no-conditional-in-test, vitest/expect-expect -- the approver skips a repeated wait; `use` asserts
/*
 * The libraries real apps use (NDK, welshman, applesauce), each through its own public API on its default
 * settings, against the real server with no build flag. Relay URLs are written the way each library
 * normalizes them. nostr-tools and rust-nostr are covered by c2-shared-e2e.
 */
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { setTimeout as delay } from "node:timers/promises";
import NDK, {
  NDKEvent,
  NDKNip46Signer,
  type NDKRelay,
  NDKUser,
  normalizeRelayUrl as ndkRelayUrl,
} from "@nostr-dev-kit/ndk";
import { Nip46Broker, Nip46Signer } from "@welshman/signer";
import { makeSecret, normalizeRelayUrl as welshmanRelayUrl } from "@welshman/util";
import { normalizeURL as applesauceRelayUrl } from "applesauce-core/helpers/url";
import { RelayPool } from "applesauce-relay";
import { NostrConnectSigner } from "applesauce-signers";
import type { NostrEvent } from "nostr-tools/core";
import * as nip04 from "nostr-tools/nip04";
import { v2 as nip44 } from "nostr-tools/nip44";
import { generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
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

/** How long an app waits for one answer before this test calls it stuck. */
const ANSWER = 20_000;

interface Crypto {
  encrypt(peer: string, text: string): Promise<string>;
  decrypt(peer: string, box: string): Promise<string>;
}
interface Draft {
  kind: number;
  created_at: number;
  content: string;
  tags: string[][];
}
/** A connected app, as far as its library lets it use the signer. */
interface Session {
  publicKey(): Promise<string>;
  sign(draft: Draft): Promise<NostrEvent>;
  nip04: Crypto;
  nip44: Crypto;
  close(): void | Promise<void>;
}
interface Library {
  name: string;
  /** Its own outside relay: the server prepares the same one for an account only twice in 10 seconds. */
  relay: "externalRelay" | "outbound" | "switchedRelay";
  /** Logs in with a bunker:// URI the user pasted. */
  bunker(uri: string): Promise<Session>;
  /** Shows a nostrconnect:// URI for `relay`; `session` settles when a signer answers it. */
  nostrconnect(relay: string): Promise<{ uri: string; session: Promise<Session> }>;
}

const ndkUser = (pubkey: string) => new NDKUser({ pubkey });

function ndkSession(signer: NDKNip46Signer, ndk: NDK): Session {
  const crypto = (scheme: "nip04" | "nip44"): Crypto => ({
    encrypt: (peer, text) => signer.encrypt(ndkUser(peer), text, scheme),
    decrypt: (peer, box) => signer.decrypt(ndkUser(peer), box, scheme),
  });
  return {
    publicKey: () => signer.getPublicKey(),
    async sign(draft) {
      const event = new NDKEvent(ndk, draft);
      await event.sign(signer);
      return event.rawEvent();
    },
    nip04: crypto("nip04"),
    nip44: crypto("nip44"),
    close() {
      signer.stop();
    },
  };
}

function welshmanSession(broker: Nip46Broker): Session {
  const signer = new Nip46Signer(broker);
  return {
    publicKey: () => signer.getPubkey(),
    sign: (draft) => signer.sign(draft),
    nip04: signer.nip04,
    nip44: signer.nip44,
    close: () => signer.cleanup(),
  };
}

function applesauceSession(signer: NostrConnectSigner, pool: RelayPool): Session {
  const { nip04: legacy, nip44: current } = signer;
  if (legacy === undefined || current === undefined)
    throw new Error("applesauce has no DM methods");
  return {
    publicKey: () => signer.getPublicKey(),
    sign: (draft) => signer.signEvent(draft),
    nip04: legacy,
    nip44: current,
    async close() {
      await signer.close();
      for (const url of pool.relays.keys()) pool.remove(url, true);
    },
  };
}

const libraries: Library[] = [
  {
    name: "NDK",
    relay: "externalRelay",
    async bunker(uri) {
      const ndk = new NDK();
      const signer = NDKNip46Signer.bunker(ndk, uri);
      await signer.blockUntilReady();
      return ndkSession(signer, ndk);
    },
    nostrconnect(relay) {
      const ndk = new NDK();
      const signer = NDKNip46Signer.nostrconnect(ndk, ndkRelayUrl(relay), undefined, {
        name: "NDK app",
      });
      if (signer.nostrConnectUri === undefined) throw new Error("NDK made no URI");
      return Promise.resolve({
        uri: signer.nostrConnectUri,
        session: signer.blockUntilReady().then(() => ndkSession(signer, ndk)),
      });
    },
  },
  {
    name: "welshman",
    relay: "outbound",
    async bunker(uri) {
      const { relays, signerPubkey, connectSecret } = Nip46Broker.parseBunkerUrl(uri);
      const broker = new Nip46Broker({ relays, signerPubkey, clientSecret: makeSecret() });
      const result = await broker.connect(connectSecret);
      if (result !== "ack") throw new Error("welshman connect was not acknowledged");
      return welshmanSession(broker);
    },
    async nostrconnect(relay) {
      const broker = new Nip46Broker({
        relays: [welshmanRelayUrl(relay)],
        clientSecret: makeSecret(),
      });
      const uri = await broker.makeNostrconnectUrl({ name: "welshman app" });
      return {
        uri,
        session: broker
          .waitForNostrconnect(uri, AbortSignal.timeout(ANSWER))
          .then(() => welshmanSession(broker)),
      };
    },
  },
  {
    name: "applesauce",
    relay: "switchedRelay",
    async bunker(uri) {
      const pool = new RelayPool();
      return applesauceSession(await NostrConnectSigner.fromBunkerURI(uri, { pool }), pool);
    },
    nostrconnect(relay) {
      const pool = new RelayPool();
      const signer = new NostrConnectSigner({ relays: [applesauceRelayUrl(relay)], pool });
      const session = signer
        .waitForSigner(AbortSignal.timeout(ANSWER))
        .then(() => applesauceSession(signer, pool));
      const uri = signer.getNostrConnectURI({ name: "applesauce app" });
      return Promise.resolve({ uri, session });
    },
  },
];

/** Fails with `what` instead of letting a library wait for an answer that never comes. */
async function answered<T>(what: string, work: Promise<T>): Promise<T> {
  const limit = new AbortController();
  try {
    return await Promise.race([
      work,
      delay(ANSWER, undefined, { signal: limit.signal }).then(() => {
        throw new Error(`No answer: ${what}`);
      }),
    ]);
  } finally {
    limit.abort();
  }
}

type Fixture = Awaited<ReturnType<typeof launchSignerFixture>>;

describe.skipIf(!e2eEnabled)("real client libraries on default settings", () => {
  let fixture: Fixture;
  let device: Awaited<ReturnType<typeof owner>>;
  let page: Signer;
  let userKey: string;
  let disconnect: () => Promise<void>;
  const trusted = getCACertificates("default");
  /** Every request the user was asked about, as `method`. */
  const asked: string[] = [];

  beforeAll(async () => {
    fixture = await launchSignerFixture(true);
    setDefaultCACertificates([...trusted, fixture.ca]);
    vi.stubGlobal("navigator", { locks: new SharedLocks() });
    const { server } = fixture;
    device = await owner(server, 0);
    await rotate(device.log, await rotationVersion(device.log, device.key.publicKey));
    const { signer_key: signerKey, user_key: user } = await devices(server.signed(device.key));
    userKey = user;
    const account = { accountId: device.account, userKey, signerKey, db: device.db };
    const ref = await observeCurrentDevice(device.db, server.publicOrigin, {
      key: device.key.publicKey,
      account: device.account,
    });
    page = new Signer({
      ...account,
      api: server.signed(device.key),
      wasm: fixture.wasm,
      log: device.log,
      ...(ref === undefined ? {} : { current: ref }),
    });

    const journal = new Map<string, Response>();
    const worker = new SharedWorker({
      db: device.db,
      origin: server.publicOrigin,
      locks: new SharedLocks(),
      notifier: new NotificationCleanup(
        { getNotifications: () => Promise.resolve([]), showNotification: () => Promise.resolve() },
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
        server.publicOrigin,
      ),
      syncClock: () => Promise.resolve(true),
      changed: () => Promise.resolve(),
      report: (where, error) => {
        console.error(where, error);
      },
      open: async (signal, releaseSignal, release, writer) => {
        const current = await observeCurrentDevice(
          device.db,
          server.publicOrigin,
          { key: device.key.publicKey, account: device.account },
          signal,
        );
        if (
          current === undefined ||
          (writer !== undefined && !(await fenceJob(device.db, writer, current, signal)))
        )
          return null;
        const api = server.signed(device.key, gatedFetch(signal, releaseSignal, fetch, release));
        const log = openPermissionLog({
          wasm: await wasmForSync(),
          api,
          db: device.db,
          accountId: device.account,
          signerKey,
          key: device.key,
          anchor: device.anchor,
          signal,
          current,
          ...(writer === undefined ? {} : { jobWriter: writer }),
        });
        const signer = new Signer({
          ...account,
          api,
          wasm: fixture.wasm,
          log,
          ...(writer === undefined ? {} : { jobWriter: writer }),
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
      // The server can push the same wait again; the user answers it once.
      if (row === undefined || decided.has(`${push.job_id}:${row.fence}`)) return;
      decided.add(`${push.job_id}:${row.fence}`);
      asked.push(row.display.method);
      if (await mailbox.submit(row, { action: "once" }, server.signed().now()))
        await worker.resume(device.account, push.job_id);
    });
    // The real server refreshes its local signer watch on its one-second tick.
    await delay(1100);
  }, 30_000);

  afterAll(async () => {
    await disconnect?.();
    await fixture?.server.close();
    if (device !== undefined) dispose(device);
    vi.unstubAllGlobals();
    setDefaultCACertificates(trusted);
  });

  /** What an app does after it logged in. */
  async function use(session: Session): Promise<void> {
    expect(await answered("get_public_key", session.publicKey())).toBe(userKey);

    // A kind the approved permissions cover is signed without asking; a profile change asks.
    for (const [kind, questions] of [
      [1, []],
      [0, ["sign_event"]],
    ] as const) {
      asked.length = 0;
      const draft = {
        kind,
        created_at: Math.floor(Date.now() / 1000),
        content: "from a real client",
        tags: [],
      };
      // oxlint-disable-next-line eslint/no-await-in-loop -- one app sends one request at a time
      const event = await answered(`sign_event kind ${kind}`, session.sign(draft));
      expect(verifyEvent({ ...event })).toBe(true);
      expect(event).toMatchObject({ ...draft, pubkey: userKey });
      expect(asked).toEqual(questions);
    }

    const peer = generateSecretKey();
    const peerKey = getPublicKey(peer);
    const conversation = nip44.utils.getConversationKey(peer, userKey);
    /** A DM method is not covered by the connect approval, so the user is asked for it. */
    async function approved(method: string, work: () => Promise<string>): Promise<string> {
      asked.length = 0;
      const answer = await answered(method, work());
      expect(asked).toEqual([method]);
      return answer;
    }
    const sent = await approved("nip04_encrypt", () => session.nip04.encrypt(peerKey, "送る"));
    expect(nip04.decrypt(peer, userKey, sent)).toBe("送る");
    const received = nip04.encrypt(peer, userKey, "受ける");
    expect(await approved("nip04_decrypt", () => session.nip04.decrypt(peerKey, received))).toBe(
      "受ける",
    );
    const sealed = await approved("nip44_encrypt", () => session.nip44.encrypt(peerKey, "送る"));
    expect(nip44.decrypt(sealed, conversation)).toBe("送る");
    const opened = nip44.encrypt("受ける", conversation);
    expect(await approved("nip44_decrypt", () => session.nip44.decrypt(peerKey, opened))).toBe(
      "受ける",
    );
  }

  test.each(libraries)(
    "$name: bunker login, then signing and DMs",
    async (library) => {
      asked.length = 0;
      const uri = await page.createBunkerUri(expandTemplate("broad", null));
      const session = await answered("bunker login", library.bunker(uri));
      try {
        // The user chose the scope before the URI was made, so the login asks nothing.
        expect(asked).toEqual([]);
        await use(session);
      } finally {
        await session.close();
      }
    },
    60_000,
  );

  test("NDK: an app that was idle for two minutes still gets its answers", async () => {
    const uri = await page.createBunkerUri(expandTemplate("broad", null));
    const seen: { relay?: NDKRelay } = {};
    const checked = Promise.withResolvers<void>();
    const ndk = new NDK({
      netDebug(message, relay, direction) {
        seen.relay = relay;
        // NDK ends its question once it has decided whether the relay is alive.
        if (direction === "send" && message.startsWith('["CLOSE","probe-')) checked.resolve();
      },
    });
    const signer = NDKNip46Signer.bunker(ndk, uri);
    await answered("bunker login", signer.blockUntilReady());
    const session = ndkSession(signer, ndk);
    try {
      // The only change to NDK: its limit of two minutes without a message becomes a moment.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- private in NDK's types
      const idle = seen.relay?.connectivity["keepalive"] as {
        timeout: number;
        recordActivity(): void;
      };
      expect(idle.timeout).toBe(120_000);
      idle.timeout = 200;
      idle.recordActivity();
      await answered("NDK's question to an idle relay", checked.promise);
      idle.timeout = 120_000;
      idle.recordActivity();

      const draft = {
        kind: 1,
        created_at: Math.floor(Date.now() / 1000),
        content: "after a pause",
        tags: [],
      };
      const event = await answered("sign_event after a pause", session.sign(draft));
      expect(verifyEvent({ ...event })).toBe(true);
      expect(event).toMatchObject({ ...draft, pubkey: userKey });
    } finally {
      await session.close();
    }
  }, 60_000);

  test.each(libraries)(
    "$name: nostrconnect over an outside relay, then signing and DMs",
    async (library) => {
      const relay = fixture[library.relay];
      const prior = relay.subscriptions();
      const offer = await library.nostrconnect(relay.url);
      void offer.session.catch(() => {});
      // The app listens before the user hands the URI to Rime.
      await expect.poll(relay.subscriptions, { timeout: ANSWER }).toBeGreaterThan(prior);
      expect((await page.sharedOutbound.connect(offer.uri, "broad")).kind).toBe("completed");
      const session = await answered("nostrconnect login", offer.session);
      try {
        await use(session);
      } finally {
        await session.close();
      }
    },
    60_000,
  );
});

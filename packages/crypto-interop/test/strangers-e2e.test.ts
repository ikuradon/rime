// oxlint-disable import/max-dependencies, eslint/max-lines-per-function -- phones, apps and strangers against one real server
/*
 * Senders that are not connected to a signer ring no phone, on the relay of the server or on an outside relay.
 * Those with the ticket of a bunker URI do, and share one small allowance. They cannot stop the connected apps, and
 * ordinary connecting fits into the allowance.
 */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { BunkerSigner, createNostrConnectURI, parseBunkerInput } from "nostr-tools/nip46";
import { v2 as nip44 } from "nostr-tools/nip44";
import { SimplePool } from "nostr-tools/pool";
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vite-plus/test";

import { expandTemplate } from "../../../apps/web/src/lib/signer/templates.ts";
import { SharedLocks } from "../../../apps/web/src/lib/worker/handoff-e2e-locks.ts";
import { connectPhone } from "./phone.ts";
import { e2eEnabled, jobOf, launchSignerFixture } from "./signer-fixture.ts";

const REFUSED = "rate-limited: too many requests from apps that are not connected to this signer";
const UNINVITED =
  "restricted: this app is not connected to the signer; connect it again with a new link from Rime";
const APP_WAIT = 30_000;
/** All strangers of one signer: 4 requests at once, then one every 20 seconds. */
const allowed = (since: number) => 4 + Math.floor((Date.now() - since) / 20_000);

const note = (content: string) => ({
  kind: 1,
  created_at: Math.floor(Date.now() / 1000),
  content,
  tags: [],
});

/** Twelve keys that never connected ask `signer` ten times a second, on each relay in turn, until `stop()`. */
function startFlood(signer: string, relays: readonly [string, string]) {
  const pool = new SimplePool();
  const refusals: string[] = [];
  const keys = Array.from({ length: 12 }, () => generateSecretKey());
  const ask = async (secret: Uint8Array, relay: string) => {
    const conversation = nip44.utils.getConversationKey(secret, signer);
    const request = JSON.stringify({ id: randomUUID(), method: "ping", params: [] });
    const content = nip44.encrypt(request, conversation);
    const event = { ...note(content), kind: 24133, tags: [["p", signer]] };
    await Promise.all(pool.publish([relay], finalizeEvent(event, secret))).catch(
      (error: unknown) => {
        refusals.push(String(error));
      },
    );
  };
  const ended = new AbortController();
  const work = (async () => {
    while (!ended.signal.aborted)
      for (const [index, key] of keys.entries())
        // oxlint-disable-next-line eslint/no-await-in-loop -- a steady rate below the limit of a connection
        await Promise.all([ask(key, relays[index % 2 === 0 ? 0 : 1]), delay(100)]);
  })();
  return {
    refusals,
    stop: async () => {
      ended.abort();
      await work;
      pool.destroy();
    },
  };
}

/**
 * A push service that delivers the push for the first of `jobs` after the one for the second, whenever both are on
 * their way. It writes down in `pushes` what came to it.
 */
function connectLast(jobs: () => string[], pushes: string[]) {
  const other = Promise.withResolvers<void>();
  return async (job: string) => {
    pushes.push(job);
    const [connect, next] = jobs();
    if (job === next) other.resolve();
    if (job !== connect) return;
    await Promise.race([other.promise, delay(1000)]);
    await delay(50);
  };
}

describe.skipIf(!e2eEnabled)("senders that are not connected", () => {
  let fixture: Awaited<ReturnType<typeof launchSignerFixture>>;
  const trusted = getCACertificates("default");
  const cleanups: (() => unknown)[] = [];

  beforeAll(async () => {
    fixture = await launchSignerFixture(true, "shared", false, { RUST_LOG: "debug" });
    setDefaultCACertificates([...trusted, fixture.ca]);
    vi.stubGlobal("navigator", { locks: new SharedLocks() });
  }, 30_000);

  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  afterAll(async () => {
    await fixture?.server.close();
    vi.unstubAllGlobals();
    setDefaultCACertificates(trusted);
  });

  async function phoneOf(
    account: number,
    pushed: (job: string) => void | Promise<void>,
    relay?: string,
  ) {
    const phone = await connectPhone(fixture, {
      account,
      timeout: APP_WAIT,
      pressing: () => {},
      pushed,
      ...(relay === undefined ? {} : { relay }),
    });
    cleanups.push(() => phone.close());
    const pointer = async () => {
      const uri = await phone.page.createBunkerUri(expandTemplate("broad", null));
      const parsed = await parseBunkerInput(uri);
      if (parsed === null) throw new Error("Unreadable bunker URI");
      return parsed;
    };
    return { ...phone, pointer };
  }

  test("a new app that sends its connect three times, and a second new app in the same minute", async () => {
    const { app, pointer } = await phoneOf(0, () => {});
    const bunker = await pointer();
    const second = BunkerSigner.fromBunker(generateSecretKey(), bunker, { timeout: APP_WAIT });
    cleanups.push(() => second.close());
    const connect = () => second.sendRequest("connect", [bunker.pubkey, String(bunker.secret)]);
    expect(await Promise.all([connect(), connect(), connect()])).toEqual(["ack", "ack", "ack"]);

    // From its answer on the app counts as connected: it may send all that it needs at its start.
    const [key, ...events] = await Promise.all([
      second.getPublicKey(),
      ...["a", "b", "c", "d"].map((content) => second.signEvent(note(content))),
    ]);
    expect(events.map((event) => verifyEvent(event))).toEqual([true, true, true, true]);
    expect(new Set(events.map((event) => event.pubkey))).toEqual(new Set([key]));

    // Four requests of new apps are used up, so a third new app has to wait. The connected ones do not.
    const third = BunkerSigner.fromBunker(generateSecretKey(), await pointer(), {
      timeout: APP_WAIT,
    });
    cleanups.push(() => third.close());
    await expect(third.connect()).rejects.toThrow(REFUSED);
    expect(verifyEvent(await app.signEvent(note("first app")))).toBe(true);
  }, 90_000);

  test("an app that asks for the key together with its connect logs in, whichever push comes first", async () => {
    const pool = new SimplePool();
    cleanups.push(() => {
      pool.destroy();
    });
    const published = vi.spyOn(pool, "publish");
    const pushes: string[] = [];
    let account = "";
    /** The jobs of the new app, in the order in which it sent them. */
    const jobs = () => published.mock.calls.map(([, event]) => jobOf(account, event.id));
    const phone = await phoneOf(3, connectLast(jobs, pushes));
    ({ account } = phone.device);
    const user = await phone.app.getPublicKey();
    const bunker = await phone.pointer();
    pushes.length = 0;
    const app = BunkerSigner.fromBunker(generateSecretKey(), bunker, { pool, timeout: APP_WAIT });
    cleanups.push(() => app.close());

    const login = await Promise.allSettled([app.connect(), app.getPublicKey()]);
    expect(login).toEqual([
      { status: "fulfilled", value: undefined },
      { status: "fulfilled", value: user },
    ]);
    expect([...new Set(pushes)]).toEqual(jobs());
    expect(verifyEvent(await app.signEvent(note("logged in")))).toBe(true);
  }, 60_000);

  test("an app that logged out comes back, and a flood on both relays does not touch it", async () => {
    const jobs = new Set<string>();
    const { app, appKey, pointer, page, signerKey } = await phoneOf(
      1,
      (job) => {
        jobs.add(job);
      },
      fixture.external,
    );
    // An app that logged out is new again. With the same key it connects again at once.
    await app.logout();
    const began = Date.now();
    const returning = BunkerSigner.fromBunker(appKey, await pointer(), { timeout: APP_WAIT });
    cleanups.push(() => returning.close());
    await returning.connect();
    expect(await returning.switchRelays()).toBe(true);

    const known = jobs.size;
    // The flood comes from somebody who got hold of a bunker URI.
    const [invitation] = (await pointer()).relays;
    const { refusals, stop } = startFlood(signerKey, [String(invitation), fixture.external]);
    cleanups.push(stop);
    await expect.poll(() => refusals.length, { timeout: 20_000 }).toBeGreaterThan(20);

    let own = 0;
    for (const content of ["one", "two", "three"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- one app sends one request at a time
      expect(verifyEvent(await returning.signEvent(note(content)))).toBe(true);
      own += 1;
    }
    expect(new Set(refusals)).toEqual(new Set([`Error: ${REFUSED}`]));
    // The logout above and this app's connect came before the flood.
    expect(jobs.size - known - own).toBeLessThanOrEqual(allowed(began) - 1);

    // A new app is refused in clear words, and connects when the user starts it from Rime.
    const late = BunkerSigner.fromBunker(generateSecretKey(), await pointer(), {
      timeout: APP_WAIT,
    });
    cleanups.push(() => late.close());
    await expect(late.connect()).rejects.toThrow(REFUSED);
    const invited = generateSecretKey();
    const uri = createNostrConnectURI({
      clientPubkey: getPublicKey(invited),
      relays: [fixture.outbound.url],
      secret: randomUUID(),
      name: "Invited",
    });
    const listening = fixture.outbound.subscriptions();
    const waiting = BunkerSigner.fromURI(invited, uri, { timeout: APP_WAIT }, APP_WAIT);
    void waiting.catch(() => {});
    await expect.poll(fixture.outbound.subscriptions).toBeGreaterThan(listening);
    expect((await page.sharedOutbound.connect(uri, "broad")).kind).toBe("completed");
    const guest = await waiting;
    cleanups.push(() => guest.close());
    expect(verifyEvent(await guest.signEvent(note("invited")))).toBe(true);

    // After the flood the refused app gets in within a minute, although it kept trying.
    await stop();
    await expect
      .poll(() => late.connect().then(() => "connected", String), {
        timeout: 60_000,
        interval: 2_000,
      })
      .toBe("connected");
    expect(verifyEvent(await late.signEvent(note("late")))).toBe(true);
  }, 240_000);

  test("a flood without a ticket rings no phone and keeps no new app out", async () => {
    const jobs = new Set<string>();
    const { app, pointer, signerKey } = await phoneOf(
      4,
      (job) => {
        jobs.add(job);
      },
      fixture.external,
    );
    expect(verifyEvent(await app.signEvent(note("first")))).toBe(true);
    const before = jobs.size;
    const { refusals, stop } = startFlood(signerKey, [fixture.builtin, fixture.external]);
    cleanups.push(stop);
    await expect.poll(() => refusals.length, { timeout: 20_000 }).toBeGreaterThan(40);
    expect(new Set(refusals)).toEqual(new Set([`Error: ${UNINVITED}`]));
    expect(jobs.size).toBe(before);

    const invited = BunkerSigner.fromBunker(generateSecretKey(), await pointer(), {
      timeout: APP_WAIT,
    });
    cleanups.push(() => invited.close());
    await invited.connect();
    expect(verifyEvent(await invited.signEvent(note("invited")))).toBe(true);
    expect(jobs.size).toBe(before + 2);
  }, 90_000);

  test("an app connects by the address with the ticket, and no log shows it", async () => {
    const { pointer } = await phoneOf(2, () => {});
    const bunker = await pointer();
    const ticket = String(new URL(String(bunker.relays[0])).searchParams.get("t"));
    expect(ticket).toMatch(/^[0-9a-f]{64}$/u);
    const app = BunkerSigner.fromBunker(generateSecretKey(), bunker, { timeout: APP_WAIT });
    cleanups.push(() => app.close());
    await app.connect();
    expect(verifyEvent(await app.signEvent(note("by the ticket's address")))).toBe(true);

    const log = fixture.server.log();
    expect(log).toContain("DEBUG");
    expect(log).not.toContain(ticket);
    expect(log).not.toContain("?t=");
  }, 60_000);
});

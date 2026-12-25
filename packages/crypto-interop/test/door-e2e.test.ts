// oxlint-disable import/max-dependencies, eslint/max-lines-per-function -- phones, apps and strangers against one real server
/*
 * Who may ring a phone: the apps that the server has on record, and whoever holds the ticket of a bunker URI of
 * this signer. Everybody else is refused by the relay. An app that lost its record is told so in Rime, and
 * connects again like a new one.
 */
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { BunkerSigner, parseBunkerInput, type BunkerPointer } from "nostr-tools/nip46";
import { generateSecretKey, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vite-plus/test";

import { expandTemplate } from "../../../apps/web/src/lib/signer/templates.ts";
import { clientStatus } from "../../../apps/web/src/lib/ui/client-view.ts";
import { unblockClient } from "../../../apps/web/src/lib/ui/client-permissions.ts";
import { listClients, restrictClient } from "../../../apps/web/src/lib/ui/clients.ts";
import { stubStorage } from "../../../apps/web/src/lib/ui/flow-support.ts";
import { SharedLocks } from "../../../apps/web/src/lib/worker/handoff-e2e-locks.ts";
import { connectPhone } from "./phone.ts";
import { e2eEnabled, launchSignerFixture } from "./signer-fixture.ts";

const APP_WAIT = 30_000;
const REFUSED =
  "restricted: this app is not connected to the signer; connect it again with a new link from Rime";

const note = (content: string) => ({
  kind: 1,
  created_at: Math.floor(Date.now() / 1000),
  content,
  tags: [],
});

describe.skipIf(!e2eEnabled)("the door of the relay", () => {
  let fixture: Awaited<ReturnType<typeof launchSignerFixture>>;
  const trusted = getCACertificates("default");
  const cleanups: (() => unknown)[] = [];

  beforeAll(async () => {
    // No protocol is named, as in an ordinary deployment.
    fixture = await launchSignerFixture(true);
    setDefaultCACertificates([...trusted, fixture.ca]);
    vi.stubGlobal("navigator", { locks: new SharedLocks() });
    stubStorage();
  }, 30_000);

  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  afterAll(async () => {
    await fixture?.server.close();
    vi.unstubAllGlobals();
    setDefaultCACertificates(trusted);
  });

  async function phoneOf(account: number, pushed: (job: string) => void = () => {}) {
    const phone = await connectPhone(fixture, {
      account,
      timeout: APP_WAIT,
      pressing: () => {},
      pushed,
    });
    cleanups.push(() => phone.close());
    const pointer = async () => {
      const uri = await phone.page.createBunkerUri(expandTemplate("broad", null));
      const parsed = await parseBunkerInput(uri);
      if (parsed === null) throw new Error("Unreadable bunker URI");
      return parsed;
    };
    const settings = {
      api: fixture.server.signed(phone.device.key),
      log: phone.device.log,
      accountId: phone.device.account,
      signerKey: phone.signerKey,
    };
    /** What the page with the list of apps says about this one. */
    const shown = async (key: Uint8Array) => {
      const rows = await listClients(settings);
      const row = rows.find(({ client }) => client === getPublicKey(key));
      return row === undefined ? "not listed" : clientStatus(row, false).label;
    };
    return { ...phone, pointer, settings, shown };
  }

  /** An app at this address. By default it is a new one. */
  function appAt(pointer: BunkerPointer, relay = pointer.relays[0], key = generateSecretKey()) {
    const address = { ...pointer, relays: [String(relay)] };
    const app = BunkerSigner.fromBunker(key, address, { timeout: APP_WAIT });
    cleanups.push(() => app.close());
    return app;
  }

  test("Rime says that an app without a record must be connected again, and that works", async () => {
    const { app, appKey, pointer, shown } = await phoneOf(0);
    // The log confirms a connection with the app's next request.
    expect(verifyEvent(await app.signEvent(note("first")))).toBe(true);
    expect(await shown(appKey)).toBe("接続中");
    await fixture.server.restart(() => {
      fixture.server.loseClientSession(getPublicKey(appKey));
    });
    await expect.poll(() => shown(appKey), { timeout: 10_000 }).toBe("つなぎ直しが必要");

    // An app like this comes later than the ticket in its address lives.
    const lost = appAt(await pointer(), fixture.builtin, appKey);
    await expect(lost.signEvent(note("lost"))).rejects.toThrow(REFUSED);

    const again = appAt(await pointer(), undefined, appKey);
    await again.connect();
    expect(verifyEvent(await again.signEvent(note("again")))).toBe(true);
    expect(await shown(appKey)).toBe("接続中");
  }, 90_000);

  test("a stranger rings no phone without the ticket, and the ticket alone connects nobody", async () => {
    const jobs = new Set<string>();
    const { pointer, shown } = await phoneOf(1, (job) => {
      jobs.add(job);
    });
    const other = await phoneOf(2);
    const foreign = (await other.pointer()).relays[0];
    const bunker = await pointer();
    const before = jobs.size;
    // All of them know the secret.
    for (const relay of [fixture.builtin, foreign, `${bunker.relays[0]}0`])
      // oxlint-disable-next-line eslint/no-await-in-loop -- one stranger after the other
      await expect(appAt(bunker, relay).connect()).rejects.toThrow(REFUSED);
    expect(jobs.size).toBe(before);

    const key = generateSecretKey();
    const guessing = appAt({ ...bunker, secret: "0".repeat(64) }, undefined, key);
    await expect(guessing.connect()).rejects.toThrow("secret_invalid");
    await expect(guessing.signEvent(note("guessed"))).rejects.toThrow("not_connected");
    expect(jobs.size).toBe(before + 2);
    expect(await shown(key)).toBe("not listed");

    // The server knows its tickets again after a restart.
    await fixture.server.restart();
    const invited = appAt(bunker);
    await invited.connect();
    expect(verifyEvent(await invited.signEvent(note("invited")))).toBe(true);
  }, 90_000);

  test("an app that keeps an address with a broken ticket fares as with the plain one", async () => {
    const { app, appKey, pointer } = await phoneOf(3);
    const bunker = await pointer();
    const broken = `${bunker.relays[0]}0`;
    const connected = appAt(bunker, broken, appKey);
    expect(verifyEvent(await connected.signEvent(note("connected")))).toBe(true);
    await app.logout();
    // The phone itself tells an app that logged out, whatever its address is.
    for (const relay of [broken, fixture.builtin])
      // oxlint-disable-next-line eslint/no-await-in-loop -- the same app at one address after the other
      await expect(appAt(bunker, relay, appKey).signEvent(note("logged out"))).rejects.toThrow(
        "not_connected",
      );
  }, 90_000);

  test("a blocked app hears what every stranger hears, and works again once it is unblocked", async () => {
    const { app, appKey, pointer, settings, shown } = await phoneOf(4);
    expect(verifyEvent(await app.signEvent(note("before")))).toBe(true);
    const client = getPublicKey(appKey);
    await restrictClient(settings, client, "block", 0);
    expect(await shown(appKey)).toBe("ブロック中");
    await expect(app.signEvent(note("blocked"))).rejects.toThrow(REFUSED);
    // Not even with a new URI.
    await expect(appAt(await pointer(), undefined, appKey).connect()).rejects.toThrow(REFUSED);

    const row = (await listClients(settings)).find((entry) => entry.client === client);
    await unblockClient(settings, client, expandTemplate("broad", null), {
      generation: Number(row?.session?.generation),
      basis: Number(row?.startBasis),
    });
    expect(await shown(appKey)).toBe("接続中");
    expect(verifyEvent(await app.signEvent(note("after")))).toBe(true);
  }, 90_000);
});

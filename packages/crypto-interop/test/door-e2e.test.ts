// oxlint-disable import/max-dependencies, eslint/max-lines-per-function -- phones, apps and strangers against one real server
/*
 * Who may ring a phone: the apps that the server has on record. An app without a record is told so, in Rime
 * and by the relay, and connects again like a new one.
 */
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { BunkerSigner, parseBunkerInput } from "nostr-tools/nip46";
import { getPublicKey, verifyEvent } from "nostr-tools/pure";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vite-plus/test";

import { expandTemplate } from "../../../apps/web/src/lib/signer/templates.ts";
import { clientStatus } from "../../../apps/web/src/lib/ui/client-view.ts";
import { listClients } from "../../../apps/web/src/lib/ui/clients.ts";
import { stubStorage } from "../../../apps/web/src/lib/ui/flow-support.ts";
import { SharedLocks } from "../../../apps/web/src/lib/worker/handoff-e2e-locks.ts";
import { connectPhone } from "./phone.ts";
import { e2eEnabled, launchSignerFixture } from "./signer-fixture.ts";

const APP_WAIT = 30_000;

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
    /** What the page with the list of apps says about this one. */
    const shown = async (key: Uint8Array) => {
      const rows = await listClients({
        api: fixture.server.signed(phone.device.key),
        log: phone.device.log,
        accountId: phone.device.account,
        signerKey: phone.signerKey,
      });
      const row = rows.find(({ client }) => client === getPublicKey(key));
      return row === undefined ? "not listed" : clientStatus(row, false).label;
    };
    return { ...phone, pointer, shown };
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

    const again = BunkerSigner.fromBunker(appKey, await pointer(), { timeout: APP_WAIT });
    cleanups.push(() => again.close());
    await again.connect();
    expect(verifyEvent(await again.signEvent(note("again")))).toBe(true);
    expect(await shown(appKey)).toBe("接続中");
  }, 90_000);
});

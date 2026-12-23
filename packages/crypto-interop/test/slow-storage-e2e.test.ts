// oxlint-disable import/max-dependencies, eslint/max-lines-per-function -- one phone and one app against one real server
/*
 * A server whose disk needs long for every sync still answers within the time an app
 * waits, and carries out an approval whose page was closed right after the press.
 */
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { verifyEvent } from "nostr-tools/pure";
import { afterAll, beforeAll, describe, expect, test, vi } from "vite-plus/test";

import { SharedLocks } from "../../../apps/web/src/lib/worker/handoff-e2e-locks.ts";
import { connectPhone } from "./phone.ts";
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
  let phone: Awaited<ReturnType<typeof connectPhone>> | undefined;
  const trusted = getCACertificates("default");
  /** Every wait the user was asked about, as `method`. */
  const asked: string[] = [];
  /** The delay from the moment the user presses, before the choice is saved. */
  let fromPress = 0;

  beforeAll(async () => {
    fixture = await launchSignerFixture(true, "shared", true);
    setDefaultCACertificates([...trusted, fixture.ca]);
    vi.stubGlobal("navigator", { locks: new SharedLocks() });
    phone = await connectPhone(fixture, {
      timeout: PRESSED,
      pressing(method) {
        asked.push(method);
        fixture.slowSync(fromPress);
      },
    });
  }, 60_000);

  afterAll(async () => {
    fixture?.slowSync(0);
    await phone?.close();
    await fixture?.server.close();
    vi.unstubAllGlobals();
    setDefaultCACertificates(trusted);
  });

  /** Signs an event of `kind` and returns how long the app waited. */
  async function sign(kind: number): Promise<number> {
    const draft = { kind, created_at: Math.floor(Date.now() / 1000), content: "slow", tags: [] };
    const start = performance.now();
    const event = await phone?.app.signEvent(draft);
    if (event === undefined) throw new Error("The phone is not connected");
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

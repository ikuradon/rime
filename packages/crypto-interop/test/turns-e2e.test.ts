// oxlint-disable eslint/max-lines-per-function -- one phone and two apps against one real server
/*
 * One app asks a phone for ten signatures at once. Another app that asks for one after that does not
 * wait for the ten: its request is the second that the phone works on.
 */
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import type { BunkerSigner } from "nostr-tools/nip46";
import { afterAll, beforeAll, describe, expect, test, vi } from "vite-plus/test";

import { SharedLocks } from "../../../apps/web/src/lib/worker/handoff-e2e-locks.ts";
import { connectPhone } from "./phone.ts";
import { e2eEnabled, launchSignerFixture } from "./signer-fixture.ts";

const APP_WAIT = 60_000;
const trusted = getCACertificates("default");
/** The requests whose pushes have come. */
const waiting = new Set<string>();

describe.skipIf(!e2eEnabled)("two connected apps", () => {
  let fixture: Awaited<ReturnType<typeof launchSignerFixture>>;
  let phone: Awaited<ReturnType<typeof connectPhone>>;
  let list: BunkerSigner;
  /** While the push service holds the pushes back, the phone does not start. */
  let held: PromiseWithResolvers<void> | undefined;

  beforeAll(async () => {
    fixture = await launchSignerFixture(true, "shared");
    setDefaultCACertificates([...trusted, fixture.ca]);
    vi.stubGlobal("navigator", { locks: new SharedLocks() });
    phone = await connectPhone(fixture, {
      timeout: APP_WAIT,
      pressing: () => {},
      async pushed(job) {
        waiting.add(job);
        await held?.promise;
      },
    });
    ({ app: list } = await phone.connect());
  }, 60_000);

  afterAll(async () => {
    held?.resolve();
    await list?.close();
    await phone?.close();
    await fixture?.server.close();
    vi.unstubAllGlobals();
    setDefaultCACertificates(trusted);
  });

  test(
    "one request of an app does not wait for ten of another, and all are answered",
    async () => {
      const answered: string[] = [];
      const ask = async (app: BunkerSigner, name: string, kind: number) => {
        await app.signEvent({
          kind,
          created_at: fixture.server.signed().now(),
          content: name,
          tags: [],
        });
        answered.push(name);
      };
      const pushed = (count: number) =>
        vi.waitFor(
          () => {
            expect(waiting.size).toBe(count);
          },
          { timeout: 20_000 },
        );
      held = Promise.withResolvers();
      waiting.clear();
      const work: Promise<void>[] = [];
      // In two halves: the relay takes at most eight requests of one app at the same moment.
      for (const count of [5, 10]) {
        for (const kind of [1, 7, 1, 7, 1]) work.push(ask(list, `list ${work.length}`, kind));
        // oxlint-disable-next-line eslint/no-await-in-loop -- the second half follows the first
        await pushed(count);
      }
      work.push(ask(phone.app, "note", 1));
      await pushed(11);
      held.resolve();
      await Promise.all(work);
      expect(answered).toHaveLength(11);
      // The answers of the first three requests can pass each other on their way.
      expect(answered.indexOf("note")).toBeLessThanOrEqual(2);
    },
    APP_WAIT + 30_000,
  );
});

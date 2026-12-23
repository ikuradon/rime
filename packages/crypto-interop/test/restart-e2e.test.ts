/*
 * A service manager stops the server with SIGTERM while a phone is about to complete a request. The server
 * ends cleanly, starts again, and the app that is still waiting gets its answer.
 */
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { verifyEvent } from "nostr-tools/pure";
import { afterAll, beforeAll, describe, expect, test, vi } from "vite-plus/test";

import { SharedLocks } from "../../../apps/web/src/lib/worker/handoff-e2e-locks.ts";
import { connectPhone } from "./phone.ts";
import { e2eEnabled, launchSignerFixture } from "./signer-fixture.ts";

/** How long the app waits. The server wakes a phone again only 15 seconds after the last push for a job. */
const APP_WAIT = 60_000;

type Fixture = Awaited<ReturnType<typeof launchSignerFixture>>;

describe.skipIf(!e2eEnabled)("a server stopped with SIGTERM during a request", () => {
  let fixture: Fixture;
  let phone: Awaited<ReturnType<typeof connectPhone>>;
  const trusted = getCACertificates("default");
  let armed = false;
  let stopped: Awaited<ReturnType<Fixture["server"]["terminate"]>> | undefined;
  /** The status of every attempt to complete the request. */
  const completed: number[] = [];

  beforeAll(async () => {
    fixture = await launchSignerFixture(true, "shared");
    setDefaultCACertificates([...trusted, fixture.ca]);
    vi.stubGlobal("navigator", { locks: new SharedLocks() });
    phone = await connectPhone(fixture, {
      timeout: APP_WAIT,
      // With this relay the app does not lose its connection when the server stops.
      relay: fixture.external,
      pressing: () => {},
      async transport(input, init) {
        const path = new URL(input instanceof Request ? input.url : input).pathname;
        if (!armed || !path.endsWith("/complete")) return fetch(input, init);
        stopped ??= await fixture.server.terminate();
        const reply = await fetch(input, init);
        completed.push(reply.status);
        return reply;
      },
    });
  }, 60_000);

  afterAll(async () => {
    await phone?.close();
    await fixture?.server.close();
    vi.unstubAllGlobals();
    setDefaultCACertificates(trusted);
  });

  test(
    "ends cleanly, gives up the lease, and answers the request after the start",
    async () => {
      const draft = { kind: 1, created_at: Math.floor(Date.now() / 1000), content: "", tags: [] };
      armed = true;
      expect(verifyEvent(await phone.app.signEvent(draft))).toBe(true);
      expect(stopped).toEqual({ code: 0, files: ["local.db", "main.db", "rime.lock"] });
      // The nonce of the first attempt is gone with its lease. The phone claims the job again.
      expect(completed).toEqual([409, 200]);
    },
    APP_WAIT + 10_000,
  );
});

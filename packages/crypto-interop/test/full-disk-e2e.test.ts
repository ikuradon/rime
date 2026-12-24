// oxlint-disable import/max-dependencies, eslint/max-lines-per-function -- one phone and one app against one real server
/*
 * A server whose disk was full takes requests again by itself, with and without a restart. The write that
 * failed is settled. A request that it closed is never answered, and it does not stop later ones. An answer
 * leaves only after both databases have confirmed it.
 */
import { setTimeout } from "node:timers/promises";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { verifyEvent } from "nostr-tools/pure";
import { afterAll, beforeAll, describe, expect, test, vi } from "vite-plus/test";

import { Jobs } from "../../../apps/web/src/lib/signer/jobs.ts";
import { readiness } from "../../../apps/web/src/lib/ui/server-readiness.ts";
import { SharedLocks } from "../../../apps/web/src/lib/worker/handoff-e2e-locks.ts";
import { connectPhone } from "./phone.ts";
import { e2eEnabled, launchSignerFixture } from "./signer-fixture.ts";

/** Longer than this file runs, so that the app never gives up on an old request. */
const APP_WAIT = 600_000;
/** A failing server checks its disk every five seconds. */
const SETTLED = { timeout: 15_000, interval: 200 };
/** After a lease of 10 seconds, the server announces an open job again. */
const LEASED = { timeout: 30_000, interval: 200 };
/** The server is ready again only 30 seconds after the last failure. */
const READY = { timeout: 45_000, interval: 500 };

/**
 * For each row that a failed write leaves behind: the call of the phone that writes it, and how its job ends. A
 * job whose log write failed is still open, and is answered once its lease has run out. With `late`, the disk
 * stays full past the deadline of the job, so the server's timer and its clean-up both find the job. The test
 * moves the deadline, which is two minutes away.
 */
const writes = [
  { left: "binding", call: "bind_request", after: "", ends: "closed", late: false },
  { left: "binding", call: "bind_request", after: "", ends: "closed", late: true },
  // Without the last word, the disk would be full before the server chooses the answer.
  { left: "terminal", call: "complete", after: "completed", ends: "closed", late: false },
  { left: "log", call: "records", after: "", ends: "completed", late: false },
] as const;

type Fixture = Awaited<ReturnType<typeof launchSignerFixture>>;

// The full disk is a preloaded library, which only the Linux loader takes this way.
describe.skipIf(!e2eEnabled || process.platform !== "linux")("a server whose disk was full", () => {
  let fixture: Fixture;
  let phone: Awaited<ReturnType<typeof connectPhone>>;
  const trusted = getCACertificates("default");
  /** The write that finds the disk full. */
  let next: (typeof writes)[number] | undefined;
  /** The job of the call that found the disk full. The phone also asks about earlier jobs, to close their notices. */
  let job = "";
  /** The job that the phone took up last. A call that writes the log does not name its job. */
  let claimed = "";
  /** The next answer is stored, but the disk is full before `local.db` can confirm it. */
  let unconfirmed = false;
  /** The jobs whose write found the disk full. */
  const old: { id: string; ends: string }[] = [];

  beforeAll(async () => {
    fixture = await launchSignerFixture(true, "shared", true);
    setDefaultCACertificates([...trusted, fixture.ca]);
    vi.stubGlobal("navigator", { locks: new SharedLocks() });
    phone = await connectPhone(fixture, {
      timeout: APP_WAIT,
      pressing: () => {},
      transport(input, init) {
        const path = new URL(input instanceof Request ? input.url : input).pathname;
        const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : "";
        const id = /^\/v1\/jobs\/([0-9a-f]{64})\//u.exec(path)?.[1];
        const call = /"step":"([a-z_]+)"/u.exec(body)?.[1] ?? path.split("/").at(-1);
        if (id !== undefined && call === "claim") claimed = id;
        if (next !== undefined && call === next.call) {
          job = id ?? claimed;
          fixture.fullDisk(true, next.after);
          next = undefined;
        }
        if (unconfirmed && call === "complete") {
          job = id ?? claimed;
          fixture.fullDiskAfterResponse(/"content":"([^"]+)"/u.exec(body)?.[1] ?? "no response");
          unconfirmed = false;
        }
        return fetch(input, init);
      },
    });
  }, 60_000);

  afterAll(async () => {
    fixture?.fullDisk(false);
    await phone?.close();
    await fixture?.server.close();
    vi.unstubAllGlobals();
    setDefaultCACertificates(trusted);
  });

  const ready = () =>
    readiness({ origin: fixture.server.publicOrigin, transport: fixture.server.forward });

  const jobs = () => new Jobs(fixture.server.signed(phone.device.key));

  async function stayFull(id: string, late: boolean): Promise<void> {
    if (!late) return;
    fixture.fullDiskForAll();
    fixture.server.expireJob(id);
    // The timer runs every second.
    await setTimeout(3000);
  }

  async function freeSpace(restart: boolean): Promise<void> {
    const free = () => {
      fixture.fullDisk(false);
    };
    if (restart) await fixture.server.restart(free);
    else free();
  }

  function sign(content: string) {
    const draft = { kind: 1, created_at: Math.floor(Date.now() / 1000), content, tags: [] };
    return phone.app.signEvent(draft);
  }

  test("sends an answer only after local.db has confirmed it", async () => {
    unconfirmed = true;
    let answered = false;
    const answer = sign("confirmed").then((event) => {
      answered = true;
      return event;
    });
    await expect.poll(() => fixture.server.unconfirmed(), SETTLED).toBe(true);
    await expect.poll(ready, SETTLED).toBe("failing");
    // The server publishes every second, and checks its disk every five seconds.
    await setTimeout(7000);
    expect(answered).toBe(false);
    expect(fixture.server.unconfirmed()).toBe(true);

    await freeSpace(false);
    expect(verifyEvent(await answer)).toBe(true);
    expect(fixture.server.unconfirmed()).toBe(false);
    await expect(jobs().outcome(job)).resolves.toMatchObject({ state: "completed" });
  }, 60_000);

  describe.each([{ restart: false }, { restart: true }])("restart: $restart", ({ restart }) => {
    test.each(writes)(
      "settles a $left row and answers the next request (late: $late)",
      async (write) => {
        const left = { binding: 0, terminal: 0, log: 0, [write.left]: 1 };
        next = write;
        // The app's connection to the built-in relay ends with a restart.
        void sign("old").catch(() => {});
        await expect.poll(() => fixture.server.unfinishedWrites(), SETTLED).toEqual(left);
        const id = job;
        await expect.poll(ready, SETTLED).toBe("failing");
        await stayFull(id, write.late);
        expect(fixture.server.unfinishedWrites()).toEqual(left);

        await freeSpace(restart);
        await expect
          .poll(() => fixture.server.unfinishedWrites(), SETTLED)
          .toEqual({ binding: 0, terminal: 0, log: 0 });
        expect(verifyEvent(await sign("new"))).toBe(true);

        await expect.poll(() => jobs().outcome(id), LEASED).toMatchObject({ state: write.ends });
        await expect(jobs().claim(id)).rejects.toMatchObject({ code: "job_closed" });
        old.push({ id, ends: write.ends });
      },
      60_000,
    );

    test("is ready again", async () => {
      await expect.poll(ready, READY).toBe("ready");
    }, 60_000);
  });

  test("never answered the closed requests, and has nothing left to warn about", async () => {
    const outcomes = await Promise.all(old.map(({ id }) => jobs().outcome(id)));
    expect(
      outcomes.map((outcome) => ({
        id: outcome.job_id,
        ends: outcome.state,
        answered: outcome.response_event_id !== undefined,
      })),
    ).toEqual(old.map((write) => ({ ...write, answered: write.ends === "completed" })));
    expect(old).toHaveLength(8);
    const before = fixture.server.log().length;
    await fixture.server.restart();
    expect(await ready()).toBe("ready");
    expect(fixture.server.log().slice(before)).not.toMatch(/unreconciled|unfinished|settled/u);
  });
});

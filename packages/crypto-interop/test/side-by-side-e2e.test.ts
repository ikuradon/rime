// oxlint-disable import/max-dependencies, eslint/max-lines-per-function -- the workers of a phone and an app against one real server
/*
 * With Rime swiped away the phone runs each push in a worker of its own. Ten workers write to one storage at the same
 * time, the browser ends many of these writes by itself, and the clocks of the workers differ by up to two seconds.
 * None of that is the limit of ten automatic signatures a minute.
 */
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import type { BunkerSigner } from "nostr-tools/nip46";
import { verifyEvent } from "nostr-tools/pure";
import { afterAll, beforeAll, describe, expect, test, vi } from "vite-plus/test";

import { Jobs } from "../../../apps/web/src/lib/signer/jobs.ts";
import { burstWarning } from "../../../apps/web/src/lib/signer/shared-proposal.ts";
import { endWebkit, webkit } from "../../../apps/web/src/lib/storage/browser-abort-support.ts";
import { freshFactory, must } from "../../../apps/web/src/lib/storage/test-support.ts";
import { SharedLocks } from "../../../apps/web/src/lib/worker/handoff-e2e-locks.ts";
import { connectPhone } from "./phone.ts";
import { e2eEnabled, launchSignerFixture } from "./signer-fixture.ts";

/** A request lives for 120 seconds. Its app waits a little longer. */
const LIFE = 125_000;
/** How long the other apps wait. A request that was given back is worked on again after 15 seconds. */
const APP_WAIT = 50_000;
/** The tries that the storage layer gives one write. */
const TRIES = 7;
const trusted = getCACertificates("default");

type Fixture = Awaited<ReturnType<typeof launchSignerFixture>>;
type Workers = NonNullable<Parameters<typeof connectPhone>[1]["worker"]>;

/** What the browser and the clock do to one worker. */
interface Trouble {
  /** In seconds. */
  ahead?: number;
  /** Which of its writes to the table of the limit the browser ends, counted from 1. */
  cut?: (write: number) => boolean;
}

const connections = new Map<IDBDatabase, () => boolean>();

/** The modules of workers that no push has used yet. */
const loaded: ReturnType<typeof load>[] = [];
let loading: Promise<unknown> = Promise.resolve();
/** Loads one more copy of all modules. One after the other, or the copies would share some of them. */
function load() {
  const modules = loading.then(async () => {
    vi.resetModules();
    return {
      ...(await import("./phone.ts")),
      ...(await import("../../../apps/web/src/lib/storage/test-support.ts")),
    };
  });
  loading = modules;
  return modules;
}

/** Each push gets a worker with modules, a connection and a clock of its own. `next` says what happens to it. */
function ownWorkers(fixture: Fixture, storage: IDBFactory, next: (job: string) => Trouble) {
  const stages: string[] = [];
  const stage = (name: string) => {
    stages.push(name);
  };
  const worker: Workers = async (phone, job) => {
    const { ahead = 0, cut = () => false } = next(job);
    const { startWorker, tab } = await (loaded.shift() ?? load());
    let writes = 0;
    const open = (...request: Parameters<IDBFactory["open"]>) => {
      const opening = storage.open(...request);
      opening.addEventListener("success", () => {
        connections.set(opening.result, () => {
          writes += 1;
          return cut(writes);
        });
      });
      return opening;
    };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a tab only opens databases
    const db = tab({ open } as Parameters<typeof tab>[0]);
    return startWorker(fixture, phone, { db, ahead, stage });
  };
  return { worker, stages };
}

/** Ten workers at once, with clocks one second behind, right or one second ahead. */
function burst() {
  const seen = new Set<string>();
  const next = (job: string): Trouble => {
    const place = seen.size;
    if (seen.has(job) || place >= 10) return { ahead: -1 };
    seen.add(job);
    const ahead = (place % 3) - 1;
    // The browser ends every try of the first reservation, or of the one right before the signature.
    if (place < 2) return { ahead, cut: (write) => write > place && write <= place + TRIES };
    return { ahead, cut: (write) => write <= place % 5 };
  };
  return { seen, next };
}

const note = (kind: number, content: string) => ({
  kind,
  created_at: Math.floor(Date.now() / 1000),
  content,
  tags: [],
});

const sign = async (app: BunkerSigner, kind: number, content: string) => {
  const event = await app.signEvent(note(kind, content));
  expect(verifyEvent(event)).toBe(true);
  return event.content;
};

describe.skipIf(!e2eEnabled)("a phone that runs each push in a worker of its own", () => {
  let fixture: Fixture;
  const phones: Awaited<ReturnType<typeof phoneOf>>[] = [];
  const closing: (() => Promise<void>)[] = [];
  /** The one request of the third phone. It lives for two minutes, beside the other cases. */
  let never: Promise<string>;

  beforeAll(async () => {
    fixture = await launchSignerFixture(true, "shared");
    setDefaultCACertificates([...trusted, fixture.ca]);
    vi.stubGlobal("navigator", { locks: new SharedLocks() });
    webkit(() => "commit", {
      alone: true,
      cuts: (key, db) =>
        Array.isArray(key) && key.at(-1) === "auto-sign" && connections.get(db)?.() === true,
    });
    // Before the first worker has modules of its own: the fixture and the pages share theirs.
    // oxlint-disable-next-line eslint/no-await-in-loop -- one after the other
    for (const account of [0, 1, 2]) phones.push(await phoneOf(account));
    const third = must(phones[2]);
    third.next = () => ({ cut: () => true });
    never = sign(third.app, 1, "never").catch(String);
  }, 60_000);

  afterAll(async () => {
    await Promise.all(closing.map((close) => close()));
    endWebkit();
    await fixture?.server.close();
    vi.unstubAllGlobals();
    setDefaultCACertificates(trusted);
  });

  async function phoneOf(account: number) {
    const storage = freshFactory();
    /** What the user was shown for each request that asked. */
    const asked: (string | undefined)[] = [];
    /** The job of every push, as often as it came. */
    const pushes: string[] = [];
    /** `next`: what happens to the worker of this push. `start`: when the workers begin their work. */
    const own: { next?: (job: string) => Trouble; start?: Promise<void> } = {};
    const { worker, stages } = ownWorkers(fixture, storage, (job) => own.next?.(job) ?? {});
    const phone = await connectPhone(fixture, {
      account,
      storage,
      timeout: account === 2 ? LIFE : APP_WAIT,
      pressing(_method, summary) {
        asked.push(summary);
      },
      async worker(shared, job) {
        // The connection of the app is not part of the case.
        if (own.next === undefined) return null;
        pushes.push(job);
        const started = await worker(shared, job);
        await own.start;
        return started;
      },
    });
    closing.push(() => phone.close());
    const outcome = (job: string) => new Jobs(fixture.server.signed(phone.device.key)).outcome(job);
    return Object.assign(own, { app: phone.app, asked, pushes, stages, outcome });
  }

  test("a worker whose clock is two seconds behind signs right after another one", async () => {
    const phone = must(phones[0]);
    const { app, asked, stages } = phone;
    phone.next = () => ({ ahead: 2 });
    await sign(app, 1, "ahead");
    stages.length = 0;
    // As on the phone: the browser ended the first four tries of the reservation.
    phone.next = () => ({ cut: (write) => write <= 4 });
    await sign(app, 1, "behind");
    expect({ asked, stages }).toEqual({
      asked: [],
      stages: ["claimed", "signing", "signed", "completed"],
    });
  }, 60_000);

  test("ten workers sign ten requests at once, and the eleventh asks as before", async () => {
    const phone = must(phones[1]);
    const { app, asked, pushes, stages } = phone;
    const { seen, next } = burst();
    phone.next = next;
    loaded.push(...Array.from({ length: 14 }, load));
    await Promise.all(loaded);
    const start = Promise.withResolvers<void>();
    phone.start = start.promise;
    const work: Promise<string>[] = [];
    // In two halves: the relay takes at most eight requests of one app at the same moment.
    for (const count of [5, 10]) {
      while (work.length < count) work.push(sign(app, 1, `note ${work.length}`));
      // oxlint-disable-next-line eslint/no-await-in-loop -- the second half follows the first
      await vi.waitFor(
        () => {
          expect(seen.size).toBe(count);
        },
        { timeout: 10_000 },
      );
    }
    start.resolve();
    const results = await Promise.all(work.map((answer) => answer.catch(String)));
    expect({ asked, results }).toEqual({
      asked: [],
      results: work.map((_, index) => `note ${index}`),
    });
    expect(stages.filter((stage) => stage === "completed")).toHaveLength(10);
    // Two were given back and signed at their next push.
    expect(pushes.length).toBeGreaterThanOrEqual(12);

    expect(await sign(app, 1, "one more")).toBe("one more");
    expect(asked).toEqual([expect.stringContaining(burstWarning)]);
  }, 90_000);

  test(
    "a request whose reservation is never written is not signed, asked or refused",
    async () => {
      const { asked, pushes, stages, outcome } = must(phones[2]);
      const state = async () => (await outcome(String(pushes[0]))).state;
      await expect.poll(state, { timeout: LIFE, interval: 1000 }).not.toBe("open");
      expect(await state()).toBe("closed");
      expect(asked).toEqual([]);
      expect(new Set(stages)).toEqual(new Set(["claimed", "released"]));
      expect(new Set(pushes).size).toBe(1);
      expect(pushes.length).toBeLessThanOrEqual(8);
      expect(await never).toContain("timeout after");
    },
    LIFE + 15_000,
  );
});

/* oxlint-disable vitest/no-conditional-in-test, typescript/no-unsafe-type-assertion, eslint/max-lines-per-function, import/max-dependencies, eslint/no-await-in-loop, typescript/unbound-method, eslint/no-promise-executor-return, typescript/strict-void-return -- 差し戻し 2（t110-2 の R2・R3）の回帰試験。実サーバ・実 wasm で期限と書込みの境界を一つずつ再現する */
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  RecipientEnrollment,
  sasTarget,
  type SasRecipient,
  type SasSource,
} from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  type DeviceServer,
} from "../account/integration-support.ts";
import { COMPARISON_MS } from "./deadline.ts";
import { newOwner } from "./integration-support.ts";
import { offerToRecipient } from "./offer.ts";
import {
  beginD1,
  beginD2,
  enrollmentStarts,
  newRecipient,
  posted,
  published,
  tap,
  until,
  verifiedPair,
} from "./sas-support.ts";
import type { Trial } from "./trial.ts";
import { testWriter } from "../storage/test-support.ts";

let fixture: DeviceServer;
beforeEach(async () => {
  if (available) fixture = await launchDeviceServer(2);
}, 20_000);
afterEach(async () => {
  vi.restoreAllMocks();
  if (available) await fixture?.close();
});

function env(owner: Awaited<ReturnType<typeof newOwner>>, trial: Trial, fetcher?: typeof fetch) {
  return {
    wasm: fixture.wasm,
    db: owner.profile.db,
    api: fixture.signed(owner.key, fetcher),
    source: owner.source,
    trial,
  };
}

async function pair() {
  const owner = await newOwner(fixture, 0);
  const recipient = newRecipient(fixture);
  const d2 = await beginD2(fixture, recipient);
  const d1 = await beginD1(fixture, owner, await published(d2));
  const { o1, o2 } = await verifiedPair(d1, d2);
  return { owner, recipient, d1, d2, o1, o2 };
}

/**
 * Runs `jump` right after the next put of a durable operation whose request target contains
 * `target`: the time passes between the last check and the send, inside the operation's own save.
 */
function jumpAfterOpSave(target: string, jump: () => void): void {
  const original = IDBObjectStore.prototype.put;
  let fired = false;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    ...args: Parameters<typeof original>
  ) {
    const result = original.apply(this, args);
    const [value] = args as [{ kind?: string } | undefined];
    if (!fired && this.name === "ops" && value?.kind?.includes(target) === true) {
      fired = true;
      jump();
    }
    return result;
  });
}

// R3 (D1): the first answer comes back after this device's 10 minutes: no commitment is made.
test.skipIf(!available)(
  "R3: D1 makes no commitment from a first answer that arrives after its 10 minutes",
  async () => {
    const owner = await newOwner(fixture, 0);
    const recipient = newRecipient(fixture);
    const d2 = await beginD2(fixture, recipient);
    const sid = await published(d2);
    const slow = tap((request, send) => {
      if (request.method === "GET" && request.path.endsWith("/messages")) {
        owner.profile.clocks.advance(COMPARISON_MS + 1000);
      }
      return send();
    });
    const watch = slow;
    await expect(beginD1(fixture, owner, sid, slow.fetcher)).rejects.toBeDefined();
    expect(posted(watch.seen, "commit1")).toHaveLength(0);
    await d2.trial.close("x");
  },
);

// R3 (D1): the enrollment's own expiry passes while the contribution's durable operation is saved.
test.skipIf(!available)(
  "R3: D1's contribution is not sent when the ticket expires while it is being saved",
  async () => {
    const { owner, d1, d2, o1 } = await pair();
    const watch = tap();
    const now = Date.now();
    jumpAfterOpSave("/messages", () => {
      vi.spyOn(Date, "now").mockReturnValue(now + 16 * 60 * 1000);
    });
    await expect(
      offerToRecipient(env(owner, d1.trial, watch.fetcher), {
        target: sasTarget(o1.handle as SasSource),
        name: "Expired",
        until: o1.enrollment,
      }),
    ).rejects.toBeDefined();
    const contributions = watch.seen.filter(
      (request) =>
        request.method === "POST" && request.body?.includes("reshare_contribution") === true,
    );
    expect(contributions).toHaveLength(0);
    await d1.trial.close("x");
    await d2.trial.close("x");
  },
  30_000,
);

// R3 (D2): the same for the storage confirmation's durable operation.
test.skipIf(!available)(
  "R3: D2's storage confirmation is not sent when the enrollment expires while it is being saved",
  async () => {
    const { owner, recipient, d1, d2, o1, o2 } = await pair();
    await offerToRecipient(env(owner, d1.trial), {
      target: sasTarget(o1.handle as SasSource),
      name: "Expiring",
      until: o1.enrollment,
    });
    const watch = tap();
    const attempt = RecipientEnrollment.fromSas(
      fixture.wasm,
      testWriter(recipient.profile.db),
      fixture.signed(recipient.key, watch.fetcher),
      recipient.key,
      o2.handle as SasRecipient,
      { until: o2.enrollment },
    );
    await attempt.prepare();
    const before = watch.seen.length;
    const now = Date.now();
    jumpAfterOpSave("/messages", () => {
      vi.spyOn(Date, "now").mockReturnValue(now + 16 * 60 * 1000);
    });
    await expect(attempt.confirmBrowser("user")).rejects.toBeDefined();
    expect(
      watch.seen
        .slice(before)
        .filter((request) => request.method === "POST" && request.path.endsWith("/messages")),
    ).toHaveLength(0);
    attempt.free();
    await d1.trial.close("x");
    await d2.trial.close("x");
  },
  30_000,
);

// R3 (driver): the 10 minutes pass while the generation is being checked, just before a send.
test.skipIf(!available)(
  "R3: a retransmission is not sent when the 10 minutes pass during its last check",
  async () => {
    const owner = await newOwner(fixture, 0);
    const recipient = newRecipient(fixture);
    let blocked = true;
    const d1Tap = tap((request) =>
      blocked && posted([request], "confirm1").length === 1
        ? Promise.reject(new TypeError("cut"))
        : null,
    );
    const d2 = await beginD2(fixture, recipient);
    const d1 = await beginD1(fixture, owner, await published(d2), d1Tap.fetcher);
    await until(
      () => d1.last()?.phase === "comparing" && d2.last()?.phase === "comparing",
      "both comparing",
    );
    await d1.driver.confirm();
    await d2.driver.confirm();
    // D1 holds both approvals, but its own confirmation never reached the relay
    expect((await d1.driver.result()).ok).toBe(true);
    const before = posted(d1Tap.seen, "confirm1").length;
    expect(before).toBeGreaterThan(0);
    // from now on the next read of the trial row (the generation check) takes the 10 minutes
    const original = IDBObjectStore.prototype.get;
    let armed = true;
    vi.spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (
      this: IDBObjectStore,
      ...args: Parameters<typeof original>
    ) {
      const [key] = args as [unknown];
      if (
        armed &&
        this.name === "meta" &&
        typeof key === "string" &&
        key.startsWith("pairing-trial:")
      ) {
        armed = false;
        owner.profile.clocks.advance(COMPARISON_MS + 1000);
      }
      return original.apply(this, args);
    });
    blocked = false;
    await new Promise<void>((done) => setTimeout(done, 700));
    expect(posted(d1Tap.seen, "confirm1")).toHaveLength(before);
    await d1.trial.close("x");
    await d2.trial.close("x");
  },
  30_000,
);

void enrollmentStarts;

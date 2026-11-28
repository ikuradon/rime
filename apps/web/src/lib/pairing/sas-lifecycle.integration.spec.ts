/* oxlint-disable vitest/no-conditional-in-test, typescript/no-unsafe-type-assertion, eslint/max-lines, eslint/max-lines-per-function, import/max-dependencies, eslint/no-await-in-loop -- 実サーバとの結合の試験。状態ごとの手順を一つずつ並べる */
import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import {
  RecipientEnrollment,
  devices,
  offerReshare,
  reshareOperation,
  restartPairingState,
  retainedPin,
  sasTarget,
  type SasRecipient,
  type SasSource,
} from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  type DeviceServer,
} from "../account/integration-support.ts";
import { listStartRecords, loadPairingIdentity } from "../storage/index.ts";
import { tab, testWriter } from "../storage/test-support.ts";
import { ApiFailure } from "../api/index.ts";
import { ENROLLMENT_MS } from "./deadline.ts";
import { FakeLocks, locksOf, newOwner } from "./integration-support.ts";
import { lockName } from "./lock.ts";
import { OfferWaiting, offerToRecipient } from "./offer.ts";
import { startRecipientSas } from "./sas-start.ts";
import {
  beginD1,
  beginD2,
  bothComparing,
  enrollmentStarts,
  enrollmentStarts as starts,
  newRecipient,
  posted,
  published,
  tap,
  tap as tapFetch,
} from "./sas-support.ts";
import { Trial, TrialClosed } from "./trial.ts";

let fixture: DeviceServer;
beforeEach(async () => {
  next = 0;
  if (available) fixture = await launchDeviceServer(2);
}, 20_000);
afterEach(async () => {
  if (available) await fixture?.close();
});

let next = 0;
const owner = () => newOwner(fixture, next++);

function owner_clock(value: Awaited<ReturnType<typeof owner>>) {
  return value.profile.clocks;
}

test.skipIf(!available)(
  "after this device's 15 minutes D1 starts nothing and D2 opens nothing",
  async () => {
    const d1Owner = await owner();
    const recipient = newRecipient(fixture);
    const d1Tap = tap();
    const d2 = await beginD2(fixture, recipient);
    const d1 = await beginD1(fixture, d1Owner, await published(d2));
    await bothComparing(d1, d2);
    await d1.driver.confirm();
    await d2.driver.confirm();
    const [o1, o2] = await Promise.all([d1.driver.result(), d2.driver.result()]);
    if (!o1.ok || !o2.ok) throw new Error("expected both to verify");
    for (const clocks of [owner_clock(d1Owner), recipient.profile.clocks]) {
      clocks.advance(ENROLLMENT_MS + 1);
    }
    await expect(
      offerToRecipient(
        {
          wasm: fixture.wasm,
          db: d1Owner.profile.db,
          api: fixture.signed(d1Owner.key, d1Tap.fetcher),
          source: d1Owner.source,
          trial: d1.trial,
        },
        { target: sasTarget(o1.handle as SasSource), name: "Too late", until: o1.enrollment },
      ),
    ).rejects.toMatchObject({ code: "enrollment_closed" });
    expect(enrollmentStarts(d1Tap.seen)).toHaveLength(0);
    const attempt = RecipientEnrollment.fromSas(
      fixture.wasm,
      testWriter(recipient.profile.db),
      fixture.signed(recipient.key),
      recipient.key,
      o2.handle as SasRecipient,
      { until: o2.enrollment },
    );
    await expect(attempt.prepare()).rejects.toMatchObject({ code: "enrollment_closed" });
    attempt.free();
    await d1.trial.close("done");
    await d2.trial.close("done");
  },
  20_000,
);

test.skipIf(!available)(
  "after a switch the old confirmation and old enrollment send nothing",
  async () => {
    const d1Owner = await owner();
    const recipient = newRecipient(fixture);
    const d1Tap = tap();
    const d2 = await beginD2(fixture, recipient);
    const d1 = await beginD1(fixture, d1Owner, await published(d2), d1Tap.fetcher);
    await bothComparing(d1, d2);
    await d1.trial.close("switch");
    await expect(d1.driver.confirm()).rejects.toBeInstanceOf(TrialClosed);
    expect(posted(d1Tap.seen, "confirm1")).toHaveLength(0);
    expect(await d1.driver.result().catch(() => "x")).toEqual({ ok: false, reason: "closed" });
    // the old generation cannot open a new enrollment either
    await expect(
      offerToRecipient(
        {
          wasm: fixture.wasm,
          db: d1Owner.profile.db,
          api: fixture.signed(d1Owner.key, d1Tap.fetcher),
          source: d1Owner.source,
          trial: d1.trial,
        },
        {
          target: {
            deviceKey: recipient.key.publicKey,
            seal: () => {
              throw new ApiFailure("invalid_request");
            },
          },
          name: "Old",
        },
      ),
    ).rejects.toBeInstanceOf(TrialClosed);
    expect(enrollmentStarts(d1Tap.seen)).toHaveLength(0);
    // the other device ends only when it learns of it (cancel is best effort)
    await d2.trial.close("done");
  },
);

// ---- A saved, then interrupted: B-only retry (architecture 4.5.3) ----

async function verify(
  d1: Awaited<ReturnType<typeof beginD1>>,
  d2: Awaited<ReturnType<typeof beginD2>>,
) {
  await bothComparing(d1, d2);
  await d1.driver.confirm();
  await d2.driver.confirm();
  const [o1, o2] = await Promise.all([d1.driver.result(), d2.driver.result()]);
  if (!o1.ok || !o2.ok) throw new Error("expected both to verify");
  return { o1, o2 };
}

test.skipIf(!available)(
  "SAS: after A is saved and the page reloads, a new SAS finishes with B only; D1 posts no new A",
  async () => {
    const d1Owner = await owner();
    const recipient = newRecipient(fixture);
    const d1Tap = tapFetch();
    // first attempt: A and B are started, D2 opens both and saves only A, then the tab closes
    const d2 = await beginD2(fixture, recipient);
    const d1 = await beginD1(fixture, d1Owner, await published(d2));
    const { o1, o2 } = await verify(d1, d2);
    const env = (trial: typeof d1.trial) => ({
      wasm: fixture.wasm,
      db: d1Owner.profile.db,
      api: fixture.signed(d1Owner.key, d1Tap.fetcher),
      source: d1Owner.source,
      trial,
    });
    const first = await offerToRecipient(env(d1.trial), {
      target: sasTarget(o1.handle as SasSource),
      name: "Retry",
      until: o1.enrollment,
    });
    expect(first.kind).toBe("started");
    const api2 = fixture.signed(recipient.key);
    const half = RecipientEnrollment.fromSas(
      fixture.wasm,
      testWriter(recipient.profile.db),
      api2,
      recipient.key,
      o2.handle as SasRecipient,
      { until: o2.enrollment },
    );
    await half.confirmBrowser("user");
    half.free();
    await d1.trial.close("tab closed");
    await d2.trial.close("tab closed");
    expect(starts(d1Tap.seen)).toHaveLength(2);

    // reload: D2 learns its A is still active and keeps it; the pending B is cancelled
    const state = await restartPairingState(
      fixture.wasm,
      testWriter(recipient.profile.db),
      api2,
      recipient.key,
      true,
    );
    if (state.status !== "pairing" || state.pin === undefined) throw new Error("expected a kept A");
    const pin = await retainedPin(fixture.wasm, recipient.profile.db, recipient.key, state.pin);
    const d2b = await beginD2(fixture, recipient, undefined, pin);
    const d1b = await beginD1(fixture, d1Owner, await published(d2b));
    const second = await verify(d1b, d2b);
    const retry = await offerToRecipient(env(d1b.trial), {
      target: sasTarget(second.o1.handle as SasSource),
      name: "Retry",
      until: second.o1.enrollment,
    });
    expect(retry).toMatchObject({ kind: "started", purposes: ["signer"] });
    // two starts before, one more now (signer): D1 never posts another A
    const all = starts(d1Tap.seen).map(
      (request) => (JSON.parse(request.body ?? "{}") as { spec: { purpose: string } }).spec.purpose,
    );
    expect(all.filter((purpose: string) => purpose === "user")).toHaveLength(1);
    expect(all.filter((purpose: string) => purpose === "signer")).toHaveLength(2);
    const attempt = RecipientEnrollment.fromSas(
      fixture.wasm,
      testWriter(recipient.profile.db),
      api2,
      recipient.key,
      second.o2.handle as SasRecipient,
      { until: second.o2.enrollment, pin: state.pin },
    );
    const done = await attempt.finishBrowser();
    expect(done.user.pairId).toBe(state.pin.user.pairId);
    const list = await devices(fixture.signed(d1Owner.key));
    expect(
      list.devices.find((device) => device.device_key === recipient.key.publicKey)?.state,
    ).toBe("active");
    attempt.free();
    await d1b.trial.close("done");
    await d2b.trial.close("done");
    // the retained identity is cleared once B is confirmed and the device is active
    expect(
      await loadPairingIdentity(
        recipient.profile.db,
        fixture.publicOrigin,
        recipient.key.publicKey,
      ),
    ).toBeUndefined();
  },
  40_000,
);

test.skipIf(!available)(
  "B-only: an ordinary A/B box is not accepted by a D2 that kept A",
  async () => {
    const d1Owner = await owner();
    const recipient = newRecipient(fixture);
    const d2 = await beginD2(fixture, recipient);
    const d1 = await beginD1(fixture, d1Owner, await published(d2));
    const { o1, o2 } = await verify(d1, d2);
    const api2 = fixture.signed(recipient.key);
    await offerToRecipient(
      {
        wasm: fixture.wasm,
        db: d1Owner.profile.db,
        api: fixture.signed(d1Owner.key),
        source: d1Owner.source,
        trial: d1.trial,
      },
      { target: sasTarget(o1.handle as SasSource), name: "X", until: o1.enrollment },
    );
    const half = RecipientEnrollment.fromSas(
      fixture.wasm,
      testWriter(recipient.profile.db),
      api2,
      recipient.key,
      o2.handle as SasRecipient,
      { until: o2.enrollment },
    );
    await half.confirmBrowser("user");
    half.free();
    await d1.trial.close("x");
    await d2.trial.close("x");
    const state = await restartPairingState(
      fixture.wasm,
      testWriter(recipient.profile.db),
      api2,
      recipient.key,
      true,
    );
    if (state.status !== "pairing" || state.pin === undefined) throw new Error("expected a kept A");
    // a QR session pinned to A, and D1 (wrongly) sends an ordinary B box
    const pinned = await RecipientEnrollment.withPin(
      fixture.wasm,
      testWriter(recipient.profile.db),
      api2,
      recipient.key,
      state.pin,
    );
    await offerReshare(
      fixture.wasm,
      testWriter(d1Owner.profile.db),
      fixture.signed(d1Owner.key),
      d1Owner.source,
      pinned.invite(),
      "X",
      "browser",
      "signer",
      reshareOperation(),
    );
    await expect(pinned.prepare()).rejects.toMatchObject({ code: "invalid_response" });
    pinned.free();
  },
  30_000,
);

test.skipIf(!available)(
  "an unknown start result blocks the next start until the old one can no longer exist",
  async () => {
    const d1Owner = await owner();
    const recipient = newRecipient(fixture);
    const d2 = await beginD2(fixture, recipient);
    const d1 = await beginD1(fixture, d1Owner, await published(d2));
    const { o1 } = await verify(d1, d2);
    // every start reaches the server but its answer is lost: the enrollment ID stays unknown
    const lost = tapFetch((request, send) => {
      if (request.method !== "POST" || request.path !== "/v1/enrollments") {
        return Promise.resolve(null);
      }
      return send().then(() => {
        throw new TypeError("answer lost");
      });
    });
    const env = (trial: typeof d1.trial, fetcher: typeof fetch) => ({
      wasm: fixture.wasm,
      db: d1Owner.profile.db,
      api: fixture.signed(d1Owner.key, fetcher),
      source: d1Owner.source,
      trial,
    });
    await expect(
      offerToRecipient(env(d1.trial, lost.fetcher), {
        target: sasTarget(o1.handle as SasSource),
        name: "Lost",
        until: o1.enrollment,
      }),
    ).rejects.toBeDefined();
    const sent = starts(lost.seen);
    expect(sent.length).toBeGreaterThanOrEqual(2);
    const records = await listStartRecords(
      d1Owner.profile.db,
      fixture.publicOrigin,
      recipient.key.publicKey,
    );
    expect(records.every((record) => !record.resolved && record.enrollmentId === null)).toBe(true);
    // for each purpose the durable record holds at least the largest ts actually signed and sent
    for (const record of records) {
      const sentTs = sent
        .filter(
          (request) =>
            (JSON.parse(request.body ?? "{}") as { spec: { purpose: string } }).spec.purpose ===
            record.purpose,
        )
        .map((request) => Number(/ts=(\d+)/u.exec(request.authorization ?? "")?.[1]));
      expect(sentTs.length).toBeGreaterThanOrEqual(2);
      expect(record.lastTs).toBe(Math.max(...sentTs));
    }
    await d1.trial.close("closed");
    await d2.trial.close("closed");

    // next generation: the same K2 starts nothing, because the old result is unknown
    const again = tapFetch();
    const d2b = await beginD2(fixture, recipient);
    // the same device key as D2's has now been used for two mailboxes; new key is not what we want here
    const d1b = await beginD1(fixture, d1Owner, await published(d2b));
    const second = await verify(d1b, d2b);
    expect(second.o2.ok).toBe(true);
    await expect(
      offerToRecipient(env(d1b.trial, again.fetcher), {
        target: sasTarget(second.o1.handle as SasSource),
        name: "Blocked",
        until: second.o1.enrollment,
      }),
    ).rejects.toBeInstanceOf(OfferWaiting);
    expect(starts(again.seen)).toHaveLength(0);
    await d1b.trial.close("done");
    await d2b.trial.close("done");
  },
  40_000,
);

test.skipIf(!available)(
  "the SAS budget: three starts, then none, across reload; a spent or refused start sends nothing",
  async () => {
    const d1Owner = await owner();
    const recipient = newRecipient(fixture);
    const watch = tapFetch();
    const start = async () => {
      const views: unknown[] = [];
      const trial = await Trial.acquire(recipient.profile.env(), "d2", recipient.key.publicKey);
      const driver = await startRecipientSas({
        wasm: fixture.wasm,
        api: fixture.signed(recipient.key, watch.fetcher),
        key: recipient.key,
        trial,
        clocks: recipient.profile.clocks,
        onView: (view) => {
          views.push(view);
        },
      });
      return { trial, driver, views };
    };
    // Three starts are spent even though nothing is ever sent for them.
    for (let n = 0; n < 3; n += 1) {
      // oxlint-disable-next-line eslint/no-await-in-loop
      const attempt = await start();
      // oxlint-disable-next-line eslint/no-await-in-loop
      await attempt.trial.close("cancelled");
      attempt.driver.stop();
    }
    await expect(start()).rejects.toMatchObject({ code: "budget_exhausted" });
    // After a reload (a new connection to the same database and a fresh lock manager):
    const reloaded = {
      ...recipient,
      profile: { ...recipient.profile, db: tab(recipient.profile.factory) },
    };
    reloaded.profile.env = () => ({
      db: reloaded.profile.db,
      origin: fixture.publicOrigin,
      locks: locksOf(new FakeLocks()),
      clocks: recipient.profile.clocks,
    });
    await expect(
      Trial.acquire(reloaded.profile.env(), "d2", recipient.key.publicKey).then(async (trial) => {
        try {
          return await startRecipientSas({
            wasm: fixture.wasm,
            api: fixture.signed(recipient.key, watch.fetcher),
            key: recipient.key,
            trial,
            clocks: recipient.profile.clocks,
          });
        } finally {
          await trial.close("x");
        }
      }),
    ).rejects.toMatchObject({ code: "budget_exhausted" });
    // a refused start also released the lock and sent nothing at all
    expect(recipient.profile.locks.isHeld(lockName(fixture.publicOrigin))).toBe(false);
    expect(watch.seen).toHaveLength(0);
    // a sid that was spent cannot be joined again by D1, and nothing is sent for it
    const sid = "ab".repeat(16);
    const first = await Trial.acquire(d1Owner.profile.env(), "d1", d1Owner.key.publicKey);
    await first.begin("sas", sid);
    await first.close("done");
    const again = tapFetch();
    await expect(beginD1(fixture, d1Owner, sid, again.fetcher)).rejects.toMatchObject({
      code: "sid_reused",
    });
    expect(again.seen).toHaveLength(0);
  },
);

test.skipIf(!available)(
  "only one tab owns a trial; a second tab is told and nothing changes",
  async () => {
    const d1Owner = await owner();
    const one = await Trial.acquire(d1Owner.profile.env(), "d1", d1Owner.key.publicKey);
    await one.begin("qr");
    await expect(
      Trial.acquire(d1Owner.profile.env(), "d1", d1Owner.key.publicKey),
    ).rejects.toMatchObject({ reason: "busy" });
    await one.guard();
    await one.close("done");
    const two = await Trial.acquire(d1Owner.profile.env(), "d1", d1Owner.key.publicKey);
    await two.begin("qr");
    // the first tab's old generation can no longer act
    await expect(one.guard()).rejects.toBeInstanceOf(TrialClosed);
    expect(two.generation).toBe(2);
    await two.close("done");
    // without Web Locks nothing starts
    await expect(
      Trial.acquire(
        { ...d1Owner.profile.env(), locks: { request: undefined as never } },
        "d1",
        d1Owner.key.publicKey,
      ),
    ).rejects.toBeDefined();
  },
);

test.skipIf(!available)(
  "an enrollment that the server already expired is not sealed over or opened by D2",
  async () => {
    const d1Owner = await owner();
    const recipient = newRecipient(fixture);
    const d2 = await beginD2(fixture, recipient);
    const d1 = await beginD1(fixture, d1Owner, await published(d2));
    const { o1, o2 } = await verify(d1, d2);
    const offer = await offerToRecipient(
      {
        wasm: fixture.wasm,
        db: d1Owner.profile.db,
        api: fixture.signed(d1Owner.key),
        source: d1Owner.source,
        trial: d1.trial,
      },
      { target: sasTarget(o1.handle as SasSource), name: "Late", until: o1.enrollment },
    );
    if (offer.kind !== "started") throw new Error("expected a started offer");
    // the registration's own deadline passes inside this device's 15 minutes
    for (const pair of Object.values(offer.pairs))
      fixture.expireRecoveryEnrollment(pair.enrollmentId, 1);
    const attempt = RecipientEnrollment.fromSas(
      fixture.wasm,
      testWriter(recipient.profile.db),
      fixture.signed(recipient.key),
      recipient.key,
      o2.handle as SasRecipient,
      { until: o2.enrollment },
    );
    const failure = await attempt.finishBrowser().catch((error: unknown) => error);
    expect(["enrollment_closed", "not_found"]).toContain((failure as { code?: string }).code);
    attempt.free();
    await d1.trial.close("done");
    await d2.trial.close("done");
  },
  30_000,
);

test.skipIf(!available)(
  "a known pending enrollment is cancelled before the next generation starts a new one",
  async () => {
    const d1Owner = await owner();
    const recipient = newRecipient(fixture);
    const d2 = await beginD2(fixture, recipient);
    const d1 = await beginD1(fixture, d1Owner, await published(d2));
    const { o1 } = await verify(d1, d2);
    const env = (trial: typeof d1.trial, fetcher?: typeof fetch) => ({
      wasm: fixture.wasm,
      db: d1Owner.profile.db,
      api: fixture.signed(d1Owner.key, fetcher),
      source: d1Owner.source,
      trial,
    });
    const first = await offerToRecipient(env(d1.trial), {
      target: sasTarget(o1.handle as SasSource),
      name: "First",
      until: o1.enrollment,
    });
    if (first.kind !== "started") throw new Error("expected a started offer");
    const oldIds = Object.values(first.pairs).map((pair) => pair.enrollmentId);
    // the user switches mode: the generation closes with both enrollments still pending
    await d1.trial.close("switch");
    await d2.trial.close("switch");

    const second = tapFetch();
    const d2b = await beginD2(fixture, recipient);
    const d1b = await beginD1(fixture, d1Owner, await published(d2b));
    const again = await verify(d1b, d2b);
    const retry = await offerToRecipient(env(d1b.trial, second.fetcher), {
      target: sasTarget(again.o1.handle as SasSource),
      name: "Second",
      until: again.o1.enrollment,
    });
    expect(retry).toMatchObject({ kind: "started", purposes: ["user", "signer"] });
    const order = second.seen
      .filter((request) => request.method === "POST")
      .map((request) =>
        request.path === "/v1/enrollments"
          ? "start"
          : oldIds.some((id) => request.path === `/v1/enrollments/${id}/messages`) &&
              request.body?.includes('"step":"cancel"') === true
            ? "cancel-old"
            : "other",
      );
    expect(order.filter((step) => step === "cancel-old")).toHaveLength(2);
    expect(order.indexOf("start")).toBeGreaterThan(order.lastIndexOf("cancel-old"));
    await d1b.trial.close("done");
    await d2b.trial.close("done");
  },
  40_000,
);

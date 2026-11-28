/* oxlint-disable eslint/no-promise-executor-return, typescript/strict-void-return, vitest/require-mock-type-parameters, typescript/unbound-method, typescript/strict-boolean-expressions, vitest/no-conditional-in-test, typescript/no-unsafe-type-assertion, eslint/max-lines, eslint/max-lines-per-function, import/max-dependencies, eslint/no-await-in-loop -- 追加の修正（t110）の回帰試験。実サーバ・実 wasm で一点ずつ再現する */
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import {
  RecipientEnrollment,
  devices,
  offerReshare,
  reshareOperation,
  restartPairingState,
  retainedPin,
  revokeDevice,
  sasTarget,
  type SasRecipient,
  type SasSource,
} from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  type DeviceServer,
} from "../account/integration-support.ts";
import { listStartRecords, loadEnrollment, updateStartRecord } from "../storage/index.ts";
import { OfferStopped, OfferWaiting, offerToRecipient, settleStarts } from "./offer.ts";
import { newOwner } from "./integration-support.ts";
import {
  beginD1,
  beginD2,
  enrollmentStarts,
  newRecipient,
  published,
  tap,
  verifiedPair,
} from "./sas-support.ts";
import { COMPARISON_MS, ENROLLMENT_MS } from "./deadline.ts";
import { Trial, TrialClosed } from "./trial.ts";
import { rawPut, withPatchedStore, testWriter } from "../storage/test-support.ts";

let fixture: DeviceServer;
beforeEach(async () => {
  if (available) fixture = await launchDeviceServer(2);
}, 20_000);
afterEach(async () => {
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

// H2: the generation closes between the update of the last-sent ts and the send itself.
test.skipIf(!available)(
  "H2: a start whose generation closes while its ts is being recorded is never sent",
  async () => {
    const { owner, d1, d2, o1 } = await pair();
    const watch = tap();
    const original = IDBObjectStore.prototype.put;
    let closing: Promise<void> | undefined;
    let puts = 0;
    // The first record put is the start record itself; the second is the last-sent ts update.
    // Right after that update, the tab's generation closes.
    await withPatchedStore(
      "put",
      function (this: IDBObjectStore, ...args: unknown[]): never {
        const [value, key] = args as [{ lastTs?: number; generation?: number }, string];
        const result = (original as (...a: unknown[]) => never).apply(this, args);
        if (
          typeof key === "string" &&
          key.startsWith("pairing-start:") &&
          value.lastTs !== undefined
        ) {
          puts += 1;
          if (puts === 2) closing ??= d1.trial.close("switch");
        }
        return result;
      },
      async () => {
        await expect(
          offerToRecipient(env(owner, d1.trial, watch.fetcher), {
            target: sasTarget(o1.handle as SasSource),
            name: "Closing",
            until: o1.enrollment,
          }),
        ).rejects.toBeInstanceOf(TrialClosed);
      },
    );
    await closing;
    expect(enrollmentStarts(watch.seen)).toHaveLength(0);
    await d2.trial.close("done");
  },
  30_000,
);

// H3: one purpose started, the other failed: the known enrollment is cancelled right away.
test.skipIf(!available)(
  "H3: when only A was started and B fails, A's enrollment is cancelled before the call returns",
  async () => {
    const { owner, d1, d2, o1 } = await pair();
    const watch = tap((request) =>
      request.method === "POST" &&
      request.path === "/v1/enrollments" &&
      request.body?.includes('"purpose":"signer"') === true
        ? Promise.reject(new TypeError("unreachable"))
        : null,
    );
    await expect(
      offerToRecipient(env(owner, d1.trial, watch.fetcher), {
        target: sasTarget(o1.handle as SasSource),
        name: "Half",
        until: o1.enrollment,
      }),
    ).rejects.toBeDefined();
    const records = await listStartRecords(
      owner.profile.db,
      fixture.publicOrigin,
      o1.handle ? (o1.handle as SasSource).recipientKey : "",
    );
    const known = records.find((record) => record.purpose === "user");
    expect(known?.enrollmentId).not.toBeNull();
    const cancels = watch.seen.filter(
      (request) =>
        request.method === "POST" &&
        request.path === `/v1/enrollments/${known?.enrollmentId}/messages` &&
        request.body?.includes('"step":"cancel"') === true,
    );
    expect(cancels).toHaveLength(1);
    expect(known?.resolved).toBe(true);
    await d1.trial.close("x");
    await d2.trial.close("x");
  },
  30_000,
);

// H4: the plaintext of the box (secret share material) is never kept in IndexedDB.
test.skipIf(!available)(
  "H4: the stored contribution holds the sealed box and the server part, no plaintext",
  async () => {
    const { owner, d1, d2, o1 } = await pair();
    const offer = await offerToRecipient(env(owner, d1.trial), {
      target: sasTarget(o1.handle as SasSource),
      name: "Sealed",
      until: o1.enrollment,
    });
    if (offer.kind !== "started") throw new Error("expected started");
    for (const pairInfo of Object.values(offer.pairs)) {
      const saved = await loadEnrollment(owner.profile.db, pairInfo.enrollmentId);
      expect(saved?.envelope).not.toBeNull();
      expect(saved?.forServer.length).toBeGreaterThan(0);
      expect(saved?.forNewDevice.length).toBe(0);
    }
    await d1.trial.close("x");
    await d2.trial.close("x");
  },
  30_000,
);

test.skipIf(!available)(
  "H4: an old record that still holds the plaintext is not resumed",
  async () => {
    const { owner, d1, d2, o1 } = await pair();
    const operation = reshareOperation();
    const target = sasTarget(o1.handle as SasSource);
    let id = "";
    const hooks = {
      ticket: (enrollmentId: string) => {
        id = enrollmentId;
        return Promise.resolve();
      },
    };
    const cut = tap((request) =>
      request.method === "POST" &&
      request.path.endsWith("/messages") &&
      request.body?.includes("reshare_contribution") === true
        ? Promise.reject(new TypeError("cut"))
        : null,
    );
    await expect(
      offerReshare(
        fixture.wasm,
        testWriter(owner.profile.db),
        fixture.signed(owner.key, cut.fetcher),
        owner.source,
        target,
        "Old",
        "browser",
        "user",
        operation,
        { hooks },
      ),
    ).rejects.toBeDefined();
    // a record written by the old code: the plaintext for the new device is kept, no box yet
    const stored = await loadEnrollment(owner.profile.db, id);
    await rawPut(owner.profile.db, "enrollments", id, {
      enrollmentId: id,
      forServer: stored?.forServer,
      forNewDevice: Uint8Array.from({ length: 429 }, (_, n) => n % 251),
      envelope: null,
      createdAt: 1,
    });
    const retry = tap();
    await expect(
      offerReshare(
        fixture.wasm,
        testWriter(owner.profile.db),
        fixture.signed(owner.key, retry.fetcher),
        owner.source,
        target,
        "Old",
        "browser",
        "user",
        operation,
      ),
    ).rejects.toBeDefined();
    // nothing was sealed from the old plaintext, and the plaintext is gone from storage
    expect(
      retry.seen.filter((request) => request.body?.includes("reshare_contribution")),
    ).toHaveLength(0);
    expect((await loadEnrollment(owner.profile.db, id))?.forNewDevice.length ?? 0).toBe(0);
    await d1.trial.close("x");
    await d2.trial.close("x");
  },
  30_000,
);

// M1 (a): the 10 minutes start before the work of starting, not after it.
test.skipIf(!available)(
  "M1: time spent before D1's first read counts against its 10 minutes",
  async () => {
    const owner = await newOwner(fixture, 0);
    const recipient = newRecipient(fixture);
    const d2 = await beginD2(fixture, recipient);
    const sid = await published(d2);
    // joining takes nine minutes of the device's clock before the relay answers
    const slow = tap((request, send) => {
      if (request.method === "GET" && request.path.endsWith("/messages")) {
        owner.profile.clocks.advance(9 * 60 * 1000);
      }
      return send();
    });
    const d1 = await beginD1(fixture, owner, sid, slow.fetcher);
    expect(d1.driver.remainingMs()).toBeLessThanOrEqual(COMPARISON_MS - 9 * 60 * 1000);
    await d1.trial.close("x");
    await d2.trial.close("x");
  },
);

// M1 (c): the answer to the box request comes after the 15 minutes: it is not opened.
test.skipIf(!available)(
  "M1: a box that arrives after this device's 15 minutes is not opened",
  async () => {
    const { owner, recipient, d1, d2, o1, o2 } = await pair();
    await offerToRecipient(env(owner, d1.trial), {
      target: sasTarget(o1.handle as SasSource),
      name: "Slow",
      until: o1.enrollment,
    });
    const slow = tap(async (request, send) => {
      const response = await send();
      if (request.method === "GET" && request.path.endsWith("/new-device")) {
        recipient.profile.clocks.advance(ENROLLMENT_MS + 1000);
      }
      return response;
    });
    const attempt = RecipientEnrollment.fromSas(
      fixture.wasm,
      testWriter(recipient.profile.db),
      fixture.signed(recipient.key, slow.fetcher),
      recipient.key,
      o2.handle as SasRecipient,
      { until: o2.enrollment },
    );
    await expect(attempt.prepare()).rejects.toMatchObject({ code: "enrollment_closed" });
    attempt.free();
    await d1.trial.close("x");
    await d2.trial.close("x");
  },
  30_000,
);

// M1 (d): the confirmation of a storage check is not started once the enrollment's expiry passed.
test.skipIf(!available)(
  "M1: a storage confirmation is not sent after the enrollment's own expiry",
  async () => {
    const { owner, recipient, d1, d2, o1, o2 } = await pair();
    const offer = await offerToRecipient(env(owner, d1.trial), {
      target: sasTarget(o1.handle as SasSource),
      name: "Expiring",
      until: o1.enrollment,
    });
    if (offer.kind !== "started") throw new Error("expected started");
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
    // the enrollment's own expiry (15 minutes from its start) passes after opening
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60 * 1000);
    const before = watch.seen.length;
    await expect(attempt.confirmBrowser("user")).rejects.toMatchObject({
      code: "enrollment_closed",
    });
    vi.restoreAllMocks();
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

// M4: the retained A is gone before B starts / when B is confirmed.
async function keptA() {
  const owner = await newOwner(fixture, 0);
  const recipient = newRecipient(fixture);
  const d2 = await beginD2(fixture, recipient);
  const d1 = await beginD1(fixture, owner, await published(d2));
  const { o1, o2 } = await verifiedPair(d1, d2);
  await offerToRecipient(env(owner, d1.trial), {
    target: sasTarget(o1.handle as SasSource),
    name: "Kept",
    until: o1.enrollment,
  });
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
  const state = await restartPairingState(
    fixture.wasm,
    testWriter(recipient.profile.db),
    api2,
    recipient.key,
    true,
  );
  if (state.status !== "pairing" || state.pin === undefined) throw new Error("expected kept A");
  return { owner, recipient, api2, pin: state.pin };
}

test.skipIf(!available)(
  "M4: D1 does not start B when the retained A is gone by then",
  async () => {
    const { owner, recipient, pin } = await keptA();
    const wasmPin = await retainedPin(fixture.wasm, recipient.profile.db, recipient.key, pin);
    const d2 = await beginD2(fixture, recipient, undefined, wasmPin);
    const d1 = await beginD1(fixture, owner, await published(d2));
    const { o1 } = await verifiedPair(d1, d2);
    let gets = 0;
    const watch = tap(async (request, send) => {
      if (request.method === "GET" && request.path === "/v1/devices") {
        gets += 1;
        // after the plan and the first read in offerReshare, the device is revoked
        if (gets === 2) await revokeDevice(owner.api, recipient.key.publicKey);
      }
      return send();
    });
    await expect(
      offerToRecipient(env(owner, d1.trial, watch.fetcher), {
        target: sasTarget(o1.handle as SasSource),
        name: "Gone",
        until: o1.enrollment,
      }),
    ).rejects.toBeInstanceOf(OfferStopped);
    expect(enrollmentStarts(watch.seen)).toHaveLength(0);
    await d1.trial.close("x");
    await d2.trial.close("x");
  },
  40_000,
);

test.skipIf(!available)(
  "M4: D2 tells a definitely lost A from an unreachable server, and releases the pin when lost",
  async () => {
    const { owner, recipient, api2, pin } = await keptA();
    const { RetainedLost } = await import("../account/recipient.ts");
    const unreachable = tap((request) =>
      request.method === "POST" ? Promise.reject(new TypeError("offline")) : null,
    );
    const offline = new RecipientEnrollment(
      fixture.wasm,
      testWriter(recipient.profile.db),
      fixture.signed(recipient.key, unreachable.fetcher),
      recipient.key,
      "browser",
      { pin },
    );
    await expect(offline.confirmBrowser("signer")).rejects.not.toBeInstanceOf(RetainedLost);
    offline.free();
    // the account owner revokes the device: its A is lost for good
    await revokeDevice(owner.api, recipient.key.publicKey);
    const online = new RecipientEnrollment(
      fixture.wasm,
      testWriter(recipient.profile.db),
      api2,
      recipient.key,
      "browser",
      { pin },
    );
    await expect(online.confirmBrowser("signer")).rejects.toBeInstanceOf(RetainedLost);
    online.free();
    void devices;
  },
  40_000,
);

// H2: an old box (here from a QR) that arrives after a switch is not opened by the new attempt.
test.skipIf(!available)(
  "H2: a box whose GET answer arrives after the generation closed is not opened",
  async () => {
    const owner = await newOwner(fixture, 0);
    const recipient = newRecipient(fixture);
    const trial2 = await Trial.acquire(recipient.profile.env(), "d2", recipient.key.publicKey);
    await trial2.begin("qr");
    let gets = 0;
    const closing = tap(async (request, send) => {
      const response = await send();
      if (request.method === "GET" && request.path.endsWith("/new-device")) {
        gets += 1;
        // the last box's answer is the one that arrives after the switch
        if (gets === 2) await trial2.close("switch");
      }
      return response;
    });
    const attempt = new RecipientEnrollment(
      fixture.wasm,
      testWriter(recipient.profile.db),
      fixture.signed(recipient.key, closing.fetcher),
      recipient.key,
      "browser",
      { guard: () => trial2.guard() },
    );
    const trial1 = await Trial.acquire(owner.profile.env(), "d1", owner.key.publicKey);
    await trial1.begin("qr");
    const { inviteTarget, pairingInvite } = await import("../account/index.ts");
    await offerToRecipient(env(owner, trial1), {
      target: inviteTarget(
        fixture.wasm,
        owner.key,
        pairingInvite(attempt.invite(), fixture.publicOrigin),
      ),
      name: "Old box",
    });
    await expect(attempt.prepare()).rejects.toBeInstanceOf(TrialClosed);
    attempt.free();
    await trial1.close("x");
  },
  30_000,
);

// 4.5.3: a ticket that arrives after the generation closed is kept for the cleanup only.
test.skipIf(!available)(
  "a ticket that arrives after the generation closed is recorded and its enrollment cancelled",
  async () => {
    const { owner, recipient, d1, d2, o1 } = await pair();
    // As the flow does it: the close waits for the start in flight, records its ticket, settles.
    const started: { offering?: Promise<unknown> } = {};
    d1.trial.setCleanup(async () => {
      await started.offering?.catch(() => {});
      await settleStarts(
        { api: d1.trial.ownerApi(fixture.signed(owner.key)), owner: d1.trial.ownerWriter() },
        recipient.key.publicKey,
      );
    });
    const late = tap(async (request, send) => {
      const response = await send();
      if (request.method === "POST" && request.path === "/v1/enrollments") {
        void d1.trial.closeSettled("switch");
      }
      return response;
    });
    const offering = offerToRecipient(env(owner, d1.trial, late.fetcher), {
      target: sasTarget(o1.handle as SasSource),
      name: "Late ticket",
      until: o1.enrollment,
    });
    started.offering = offering;
    await expect(offering).rejects.toBeInstanceOf(TrialClosed);
    await d1.trial.closeSettled("switch");
    const records = await listStartRecords(
      owner.profile.db,
      fixture.publicOrigin,
      recipient.key.publicKey,
    );
    const known = records.filter((record) => record.enrollmentId !== null);
    expect(known.length).toBeGreaterThan(0);
    // the late ticket was only used for the cleanup: cancelled, and nothing was contributed
    for (const record of known) {
      const messages = late.seen.filter(
        (request) =>
          request.method === "POST" &&
          request.path === `/v1/enrollments/${record.enrollmentId}/messages`,
      );
      expect(messages.map((request) => request.body)).toEqual(['{"step":"cancel"}']);
      expect(record.resolved).toBe(true);
    }
    await d2.trial.close("x");
  },
  40_000,
);

// 4.5.3: an unknown start is waited out to ts + 60 + 900 s by a fresh server time, to the second.
test.skipIf(!available)(
  "the wait for an unknown start ends exactly at the last ts + 960 seconds",
  async () => {
    const { owner, recipient, d1, d2, o1 } = await pair();
    // the start never reaches the server at all
    const unreachable = tap((request) =>
      request.method === "POST" && request.path === "/v1/enrollments"
        ? Promise.reject(new TypeError("never sent"))
        : null,
    );
    await expect(
      offerToRecipient(env(owner, d1.trial, unreachable.fetcher), {
        target: sasTarget(o1.handle as SasSource),
        name: "Unreached",
        until: o1.enrollment,
      }),
    ).rejects.toBeDefined();
    await d1.trial.close("x");
    await d2.trial.close("x");
    const serverNow = (await fixture.signed().server()).server_time;
    const setLast = async (lastTs: number) => {
      const records = await listStartRecords(
        owner.profile.db,
        fixture.publicOrigin,
        recipient.key.publicKey,
      );
      for (const record of records.filter((entry) => !entry.resolved)) {
        await updateStartRecord(
          testWriter(owner.profile.db),
          fixture.publicOrigin,
          recipient.key.publicKey,
          record.generation,
          record.purpose,
          (value) => ({ ...value, lastTs }),
        );
      }
    };
    const d2b = await beginD2(fixture, recipient);
    const d1b = await beginD1(fixture, owner, await published(d2b));
    const again = await verifiedPair(d1b, d2b);
    const attempt = () =>
      offerToRecipient(env(owner, d1b.trial), {
        target: sasTarget(again.o1.handle as SasSource),
        name: "Boundary",
        until: again.o1.enrollment,
      });
    // a few seconds inside the wait: still blocked
    await setLast(serverNow - 960 + 30);
    await expect(attempt()).rejects.toBeInstanceOf(OfferWaiting);
    // well past it: the old start can no longer exist, the new one proceeds
    await setLast(serverNow - 960 - 30);
    expect((await attempt()).kind).toBe("started");
    await d1b.trial.close("x");
    await d2b.trial.close("x");
  },
  40_000,
);

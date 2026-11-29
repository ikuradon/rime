// oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function, vitest/no-conditional-in-test -- The fixtures exercise the real QR entry points and faults at the transport and storage boundaries.
import { isDeepStrictEqual } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";
import { devices } from "../account/devices.ts";
import {
  available,
  launchDeviceServer,
  observePost,
  requestUrl,
} from "../account/integration-support.ts";
import { QrRetainedClosed } from "../account/qr-pin.ts";
import {
  acquireRegistration,
  listOps,
  loadPairingIdentity,
  readShare,
  RegistrationBusy,
  STORES,
} from "../storage/index.ts";
import {
  blockOwnerRelease,
  freshFactory,
  rawGet,
  rawPut,
  snapshotStorage,
  tab,
} from "../storage/test-support.ts";
import { pairingKey } from "../storage/pairing.ts";
import { boot } from "./account-flow.ts";
import { addDevice, pollJoining, startJoining } from "./device-flow.ts";
import { browser, registerOwner, required, stubStorage } from "./flow-support.ts";

let server: Awaited<ReturnType<typeof launchDeviceServer>>;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(7);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});
beforeEach(stubStorage);
afterEach(() => {
  vi.unstubAllGlobals();
});

async function partial(index: number) {
  const donorFactory = freshFactory();
  const donorRuntime = await browser(server);
  donorRuntime.db.close();
  const owner = await registerOwner(server, index, { ...donorRuntime, db: tab(donorFactory) });
  const factory = freshFactory();
  let loseA = true;
  const transport: typeof fetch = observePost(
    "storage_check",
    async ({ send }) => {
      const reply = await send();
      if (loseA) throw new Error("intentionally lost storage response");
      return reply;
    },
    server.forward,
  );
  const runtime = await browser(server, transport);
  runtime.db.close();
  const rt = { ...runtime, db: tab(factory) };
  const initial = required(await startJoining(rt), "initial invitation");
  const donor = await addDevice(owner, initial.invite, "QR receiver", "browser");
  const candidate = await initial.attempt.prepare();
  await expect(initial.attempt.confirmBrowser("user")).rejects.toMatchObject({ code: "network" });
  loseA = false;
  await initial.attempt.releaseLease();
  await donor.finish();
  const key = initial.attempt.key;
  initial.attempt.free();
  const target = (await devices(owner.api)).devices.find(
    (device) => device.device_key === key.publicKey,
  );
  expect(target?.state).toBe("enrolling");
  expect(
    target?.pairs.filter((pair) => pair.state === "active").map((pair) => pair.purpose),
  ).toEqual(["user"]);
  return {
    rt,
    owner,
    factory,
    donorFactory,
    key,
    candidate,
    close() {
      key.free();
      owner.key.free();
      owner.rt.db.close();
      rt.db.close();
    },
  };
}

test.skipIf(!available)(
  "boot resumes a legacy QR candidate and reports an unconfirmed denial on an unreserved account",
  async () => {
    const fixture = await partial(4);
    const { rt, key, candidate, owner } = fixture;
    try {
      await rawPut(rt.db, STORES.meta, pairingKey(rt.origin, key.publicKey), candidate);
      const observed = vi.fn<typeof fetch>(server.forward);
      const resumed = await boot({ ...rt, transport: observed });
      expect(resumed.kind).toBe("joining");
      if (resumed.kind === "joining") resumed.key.free();
      expect(observed.mock.calls.some(([input]) => requestUrl(input).endsWith("/v1/devices"))).toBe(
        true,
      );
      expect(
        observed.mock.calls.some(([input]) => requestUrl(input).endsWith("/self/revocation")),
      ).toBe(true);

      const deny: typeof fetch = (input, options) =>
        requestUrl(input).endsWith("/v1/devices")
          ? Promise.resolve(Response.json({ error: { code: "unauthorized" } }, { status: 401 }))
          : server.forward(input, options);
      await expect(boot({ ...owner.rt, transport: deny })).rejects.toMatchObject({
        status: 401,
        code: "unauthorized",
      });
    } finally {
      fixture.close();
    }
  },
  25_000,
);

test.skipIf(!available)(
  "the ordinary QR entry points adopt A after a lost confirmation and start and contribute B once",
  async () => {
    const fixture = await partial(0);
    const { rt, owner, key, candidate, donorFactory } = fixture;
    const donorTab = tab(donorFactory);
    const competitorRt = await browser(server);
    const competing = required(await startJoining(competitorRt), "another QR");
    let mismatch = false;
    const transport = observePost(
      "storage_challenge",
      ({ url, send }) =>
        mismatch && url.endsWith(`/${candidate.user.enrollmentId}/messages`)
          ? Promise.resolve(Response.json({ step: "active", pair_id: candidate.signer.pairId }))
          : send(),
      server.forward,
    );
    try {
      const retry = required(await startJoining({ ...rt, transport }, key), "retained invite");
      try {
        const reopened = await boot(rt);
        expect(reopened.kind).toBe("joining");
        if (reopened.kind === "joining") reopened.key.free();
        expect(retry.attempt.retainedUserPair() === candidate.user.pairId).toBe(true);
        const contributed = vi.fn<typeof fetch>(server.forward);
        const account = {
          ...owner,
          rt: { ...owner.rt, db: donorTab },
          api: server.signed(owner.key, contributed),
        };
        const first = await addDevice(owner, competing.invite, "Other QR", "browser");
        try {
          const before = await snapshotStorage(donorTab);
          await expect(
            addDevice(account, retry.invite, "B only", "browser"),
          ).rejects.toBeInstanceOf(RegistrationBusy);
          expect(contributed).not.toHaveBeenCalled();
          expect(isDeepStrictEqual(await snapshotStorage(donorTab), before)).toBe(true);
        } finally {
          await first.finish();
        }
        const offer = await addDevice(account, retry.invite, "B only", "browser");
        try {
          const later = vi.fn<typeof fetch>(server.forward);
          const before = await snapshotStorage(owner.rt.db);
          await expect(
            addDevice(
              { ...owner, api: server.signed(owner.key, later) },
              competing.invite,
              "Other QR",
              "browser",
            ),
          ).rejects.toBeInstanceOf(RegistrationBusy);
          expect(later).not.toHaveBeenCalled();
          expect(isDeepStrictEqual(await snapshotStorage(owner.rt.db), before)).toBe(true);
          expect(offer.retryingSigner).toBe(true);
          const posts = contributed.mock.calls.filter(([, options]) => options?.method === "POST");
          expect(
            posts.filter(([input]) => requestUrl(input).endsWith("/v1/enrollments")),
          ).toHaveLength(1);
          expect(posts.filter(([input]) => requestUrl(input).endsWith("/messages"))).toHaveLength(
            1,
          );
          const b = (await retry.attempt.prepare()).signer;
          mismatch = true;
          await expect(pollJoining(rt, retry.attempt)).rejects.toMatchObject({ reason: "saved" });
          expect(await readShare(rt.db, b.pairId)).toBeNull();
          mismatch = false;
          const result = required(await pollJoining(rt, retry.attempt), "active account");
          expect(isDeepStrictEqual(result.account.identity.user, candidate.user)).toBe(true);
          expect(result.account.identity.signer.pairId !== candidate.signer.pairId).toBe(true);
          expect(result.account.identity.qr).toBeUndefined();
          expect(await listOps(rt.db)).toHaveLength(0);
          expect(await offer.completed()).toBe(true);
        } finally {
          await offer.finish();
        }
      } finally {
        retry.attempt.free();
      }
    } finally {
      await competing.attempt.releaseLease();
      competing.attempt.free();
      competing.attempt.key.free();
      competitorRt.db.close();
      donorTab.close();
      fixture.close();
    }
  },
  25_000,
);

test.skipIf(!available)(
  "unknown A observations keep the pin and share and a real closed A ends a retry before B arrives",
  async () => {
    const fixture = await partial(1);
    const { rt, key, candidate } = fixture;
    const target = `/v1/enrollments/${candidate.user.enrollmentId}/messages`;
    let failure: "none" | "conflict" | "network" | "pending" = "none";
    const transport = observePost(
      "storage_challenge",
      ({ url, send }) => {
        if (!url.endsWith(target)) return send();
        if (failure === "network") return Promise.reject(new Error("connection lost"));
        if (failure === "pending")
          return Promise.resolve(
            Response.json({
              step: "storage_challenge",
              challenge_id: "42".repeat(32),
              challenge: "AQ",
            }),
          );
        if (failure === "conflict")
          return Promise.resolve(Response.json({ error: { code: "conflict" } }, { status: 409 }));
        return send();
      },
      server.forward,
    );
    try {
      const retry = required(await startJoining({ ...rt, transport }, key), "retained invite");
      const pin = await loadPairingIdentity(rt.db, rt.origin, key.publicKey);
      const share = await readShare(rt.db, candidate.user.pairId);
      try {
        const preserved = async () => {
          expect(
            isDeepStrictEqual(await loadPairingIdentity(rt.db, rt.origin, key.publicKey), pin),
          ).toBe(true);
          expect(isDeepStrictEqual(await readShare(rt.db, candidate.user.pairId), share)).toBe(
            true,
          );
        };
        failure = "conflict";
        await expect(pollJoining(rt, retry.attempt)).rejects.toMatchObject({ code: "conflict" });
        await preserved();
        failure = "network";
        await expect(pollJoining(rt, retry.attempt)).rejects.toMatchObject({ code: "network" });
        await preserved();
        failure = "pending";
        await expect(pollJoining(rt, retry.attempt)).rejects.toMatchObject({ reason: "saved" });
        await preserved();
        failure = "none";
        server.expireRecoveryEnrollment(candidate.user.enrollmentId, retry.attempt.api.now() - 1);
        await expect(pollJoining(rt, retry.attempt)).rejects.toBeInstanceOf(QrRetainedClosed);
        expect(await loadPairingIdentity(rt.db, rt.origin, key.publicKey)).toBeUndefined();
        expect(await readShare(rt.db, candidate.user.pairId)).toBeNull();
      } finally {
        share?.fill(0);
        retry.attempt.free();
      }
      const fresh = required(await startJoining(rt, key), "new A/B invitation");
      expect(fresh.attempt.retainedUserPair()).toBeUndefined();
      await fresh.attempt.releaseLease();
      fresh.attempt.free();
    } finally {
      fixture.close();
    }
  },
  25_000,
);

test.skipIf(!available).each([2, 3])(
  "retained observations are fenced across tab order and failed release (%i)",
  async (index) => {
    const fixture = await partial(index);
    const { rt, factory, key, candidate } = fixture;
    const other = tab(factory);
    const [first, second] = index === 2 ? [rt.db, other] : [other, rt.db];
    const reached = Promise.withResolvers<void>();
    const late = Promise.withResolvers<void>();
    const screen = new AbortController();
    let delayed = false;
    const transport = observePost(
      "storage_challenge",
      async ({ send }) => {
        const reply = await send();
        if (delayed) {
          reached.resolve();
          await late.promise;
        }
        return reply;
      },
      server.forward,
    );
    try {
      const retry = required(
        await startJoining({ ...rt, db: first, transport }, key, screen.signal),
        "retained invite",
      );
      delayed = true;
      const pending = pollJoining(rt, retry.attempt).catch((error: unknown) => error);
      await reached.promise;
      const competing = vi.fn<typeof fetch>(server.forward);
      const before = await snapshotStorage(second);
      await expect(
        startJoining({ ...rt, db: second, transport: competing }, key),
      ).rejects.toBeInstanceOf(RegistrationBusy);
      // The independent self-revocation check runs before registration ownership.
      expect(
        competing.mock.calls.filter(([input]) => !requestUrl(input).endsWith("/self/revocation")),
      ).toHaveLength(0);
      expect(isDeepStrictEqual(await snapshotStorage(second), before)).toBe(true);
      const release = blockOwnerRelease();
      try {
        screen.abort();
        await expect(retry.attempt.releaseLease()).rejects.toBeInstanceOf(Error);
      } finally {
        release.mockRestore();
      }
      const reopened = required(await startJoining({ ...rt, db: second }, key), "successor invite");
      const claimed = await snapshotStorage(second);
      late.resolve();
      expect(await pending).toMatchObject({ name: "AbortError" });
      expect(isDeepStrictEqual(await snapshotStorage(second), claimed)).toBe(true);
      expect(reopened.attempt.retainedUserPair() === candidate.user.pairId).toBe(true);
      await reopened.attempt.releaseLease();
      reopened.attempt.free();
      retry.attempt.free();
    } finally {
      late.resolve();
      screen.abort();
      other.close();
      fixture.close();
    }
  },
  25_000,
);

test.skipIf(!available)(
  "a B-only donor with a failed persistent release cannot send after closing",
  async () => {
    const fixture = await partial(5);
    const { owner, rt, key, donorFactory } = fixture;
    const nextTab = tab(donorFactory);
    const transport = vi.fn<typeof fetch>(server.forward);
    const donor = {
      ...owner,
      api: server.signed(owner.key, transport),
      rt: { ...owner.rt, transport },
    };
    const retry = required(await startJoining(rt, key), "retained invite");
    const offer = await addDevice(donor, retry.invite, "B only", "browser");
    try {
      expect(offer.retryingSigner).toBe(true);
      const block = blockOwnerRelease();
      try {
        await expect(offer.finish()).rejects.toBeInstanceOf(Error);
      } finally {
        block.mockRestore();
      }
      expect(await rawGet(nextTab, STORES.meta, "registration-owner")).toMatchObject({
        held: true,
        cleanup: true,
      });
      const expectClosed = async () => {
        const before = await snapshotStorage(nextTab);
        transport.mockClear();
        await expect(offer.completed()).rejects.toMatchObject({ name: "AbortError" });
        expect(transport).not.toHaveBeenCalled();
        expect(isDeepStrictEqual(await snapshotStorage(nextTab), before)).toBe(true);
      };
      await expectClosed();
      const next = await acquireRegistration(nextTab, {
        origin: rt.origin,
        expected: owner.key.publicKey,
        kind: "offer",
      });
      try {
        await expectClosed();
      } finally {
        await next.end();
      }
    } finally {
      await retry.attempt.releaseLease();
      retry.attempt.free();
      nextTab.close();
      fixture.close();
    }
  },
  25_000,
);

test.skipIf(!available)(
  "destroying a B-only donor with a late contribution cannot change the successor's storage",
  async () => {
    const fixture = await partial(6);
    const { owner, rt, key, candidate, donorFactory } = fixture;
    const nextTab = tab(donorFactory);
    const page = new AbortController();
    const reached = Promise.withResolvers<void>();
    const returned = Promise.withResolvers<void>();
    const unblocked = Promise.withResolvers<void>();
    let hold = true;
    const transport = vi.fn<typeof fetch>(
      observePost(
        "reshare_contribution",
        async ({ send }) => {
          const response = await send();
          expect(response.ok).toBe(true);
          if (hold) {
            reached.resolve();
            await returned.promise;
            unblocked.resolve();
          }
          return response;
        },
        server.forward,
      ),
    );
    const donor = {
      ...owner,
      api: server.signed(owner.key, transport),
      rt: { ...owner.rt, transport },
    };
    const retry = required(await startJoining(rt, key), "retained invite");
    const pending = addDevice(donor, retry.invite, "Old B", "browser", page.signal).then(
      () => "unexpected success",
      (error: unknown) => error,
    );
    try {
      await Promise.race([
        reached.promise,
        pending.then(() => {
          throw new Error("The contribution did not reach the server");
        }),
      ]);
      page.abort();
      expect(await pending).toMatchObject({ name: "AbortError" });
      await retry.attempt.releaseLease();
      const fresh = required(await startJoining(rt, key), "new retained invite");
      hold = false;
      try {
        const successor = await addDevice(
          { ...donor, rt: { ...donor.rt, db: nextTab } },
          fresh.invite,
          "New B",
          "browser",
        );
        try {
          expect(successor.retryingSigner).toBe(true);
          const before = await snapshotStorage(nextTab);
          const calls = transport.mock.calls.length;
          returned.resolve();
          await unblocked.promise;
          expect(isDeepStrictEqual(await snapshotStorage(nextTab), before)).toBe(true);
          expect(transport.mock.calls).toHaveLength(calls);
          const joined = required(await pollJoining(rt, fresh.attempt), "active account");
          expect(joined.account.identity.user.pairId === candidate.user.pairId).toBe(true);
        } finally {
          await successor.finish();
        }
      } finally {
        await fresh.attempt.releaseLease();
        fresh.attempt.free();
      }
    } finally {
      page.abort();
      returned.resolve();
      await pending;
      await retry.attempt.releaseLease();
      retry.attempt.free();
      nextTab.close();
      fixture.close();
    }
  },
  25_000,
);

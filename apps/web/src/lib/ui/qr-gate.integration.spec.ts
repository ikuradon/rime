// oxlint-disable import/max-dependencies, eslint/max-lines, eslint/max-lines-per-function, vitest/no-conditional-in-test -- Share the real server fixture across transport, tab, and storage fault tests.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";
import { isDeepStrictEqual } from "node:util";
import {
  devices,
  RecipientEnrollment,
  registrationClient,
  rememberDevice,
} from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  observePost,
  requestUrl,
} from "../account/integration-support.ts";
import {
  acquireRegistration,
  createQrShareStore,
  readQrRecords,
  readShare,
  recordQr,
  RegistrationBusy,
  settleQrRecord,
  STORES,
  type Writer,
} from "../storage/index.ts";
import {
  blockOwnerRelease,
  freshFactory,
  rawGet,
  snapshotStorage,
  tab,
} from "../storage/test-support.ts";
import { addDevice, pollJoining, startJoining } from "./device-flow.ts";
import { browser, registerOwner, required, stubStorage } from "./flow-support.ts";

let server: Awaited<ReturnType<typeof launchDeviceServer>>;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(3);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});
beforeEach(stubStorage);
afterEach(() => {
  vi.unstubAllGlobals();
});

test.skipIf(!available)(
  "a recipient in one tab blocks a later donor on the same database before any request",
  async () => {
    const factory = freshFactory();
    const rt = await browser(server);
    const first = tab(factory);
    const second = tab(factory);
    const owner = await registerOwner(server, 0, { ...rt, db: first });
    const receiver = await browser(server);
    const invitation = required(await startJoining(receiver), "another browser's invite");
    const reached = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const pauseDeviceList: typeof fetch = async (input, options) => {
      if (requestUrl(input).endsWith("/v1/devices")) {
        reached.resolve();
        await resume.promise;
      }
      return server.forward(input, options);
    };
    const transport = vi.fn<typeof fetch>(server.forward);
    const donor = {
      ...owner,
      api: server.signed(owner.key, transport),
      rt: { ...rt, db: second, transport },
    };
    // The receiver checks an existing key under the lock before returning "already active".
    const firstJoin = startJoining({ ...rt, db: first, transport: pauseDeviceList }, owner.key);
    try {
      await Promise.race([
        reached.promise,
        firstJoin.then(() => {
          throw new Error("no locked roster check");
        }),
      ]);
      const before = await snapshotStorage(first);
      await expect(
        addDevice(donor, invitation.invite, "Later donor", "browser"),
      ).rejects.toBeInstanceOf(RegistrationBusy);
      expect(transport).not.toHaveBeenCalled();
      expect(isDeepStrictEqual(await snapshotStorage(second), before)).toBe(true);
      resume.resolve();
      const checked = await firstJoin;
      expect(checked === null).toBe(true);
    } finally {
      resume.resolve();
      await firstJoin.catch(() => {});
      invitation.attempt.free();
      invitation.attempt.key.free();
      owner.key.free();
      first.close();
      second.close();
      rt.db.close();
      receiver.db.close();
    }
  },
  25_000,
);

test.skipIf(!available)(
  "release failure after real QR activation leaves old writers and HTTP guards dead on both sides of a new claim",
  async () => {
    const owner = await registerOwner(server, 1);
    const factory = freshFactory();
    const first = tab(factory);
    const second = tab(factory);
    const key = server.wasm.DeviceKey.generate();
    const scope = { origin: server.publicOrigin, key: key.publicKey };
    const transport = vi.fn<typeof fetch>(server.forward);
    const client = server.signed(key, transport);
    let cleanupObserved = false;
    const closed = Promise.withResolvers<{
      writer: Writer;
      api: ReturnType<typeof registrationClient>;
    }>();
    const lease = await acquireRegistration(first, {
      kind: "join",
      origin: scope.origin,
      expected: null,
      async cleanupQr(writer) {
        const api = registrationClient(client, writer, scope);
        closed.resolve({ writer, api });
        await api.request("GET", "/v1/devices/self/enrollments");
        cleanupObserved = true;
      },
    });
    await rememberDevice(lease.writer, key);
    const api = registrationClient(client, lease.writer);
    const recipient = new RecipientEnrollment(server.wasm, lease.writer, api, key, "browser");
    recipient.trackQr(lease.writer, () => {});
    recipient.retainLease(lease);
    const offer = await addDevice(owner, recipient.invite(), "G3 receiver", "browser");
    try {
      const { user } = await recipient.prepare();
      const evidence = required(
        (await readQrRecords(lease.writer, scope)).find(
          (record) => record.ticket?.id === user.enrollmentId,
        ),
        "recorded user enrollment",
      );
      const slot = createQrShareStore(lease.writer, scope, {
        id: user.enrollmentId,
        purpose: "user",
        pair: user.pairId,
      });
      const block = blockOwnerRelease();
      try {
        await expect(recipient.finishBrowser(undefined, true)).rejects.toBeInstanceOf(Error);
      } finally {
        block.mockRestore();
      }
      expect(await offer.completed()).toBe(true);
      expect(cleanupObserved).toBe(true);
      expect(await rawGet(first, STORES.meta, "registration-owner")).toMatchObject({
        held: true,
        cleanup: true,
      });
      const oldCleanup = await closed.promise;
      const stored = required(await readShare(first, user.pairId), "active share");
      const target = `/v1/enrollments/${user.enrollmentId}/messages`;
      const checkClosed = async () => {
        const before = await snapshotStorage(second);
        transport.mockClear();
        await expect(
          Promise.resolve().then(() =>
            recordQr(lease.writer, scope, {
              id: evidence.id,
              purpose: evidence.purpose,
            }),
          ),
        ).rejects.toMatchObject({ name: "AbortError" });
        await expect(api.request("POST", target, { step: "cancel" })).rejects.toMatchObject({
          name: "AbortError",
        });
        await expect(
          Promise.resolve().then(() =>
            settleQrRecord(oldCleanup.writer, scope, evidence, "closed", {
              enrollment: null,
              operations: [],
              share: stored,
            }),
          ),
        ).rejects.toMatchObject({ name: "AbortError" });
        await expect(
          oldCleanup.api.request("POST", target, { step: "cancel" }),
        ).rejects.toMatchObject({ name: "AbortError" });
        await expect(slot.write(user.pairId, stored)).rejects.toMatchObject({ name: "AbortError" });
        expect(transport).not.toHaveBeenCalled();
        expect(isDeepStrictEqual(await snapshotStorage(second), before)).toBe(true);
      };
      try {
        await checkClosed();
        const successor = await acquireRegistration(second, {
          kind: "join",
          origin: scope.origin,
          expected: scope.key,
        });
        try {
          await checkClosed();
        } finally {
          await successor.end();
        }
      } finally {
        stored.fill(0);
      }
    } finally {
      await offer.finish();
      await recipient.releaseLease().catch(() => {});
      recipient.free();
      key.free();
      owner.key.free();
      owner.rt.db.close();
      first.close();
      second.close();
    }
  },
  25_000,
);

test.skipIf(!available)(
  "a lost contribution reply is reconciled after the recipient activates",
  async () => {
    const owner = await registerOwner(server, 2);
    const receiver = await browser(server);
    const joining = required(await startJoining(receiver), "QR invitation");
    const peer = joining.attempt.key.publicKey;
    const controller = new AbortController();
    const bothAccepted = Promise.withResolvers<void>();
    const deliver = Promise.withResolvers<void>();
    let holdContribution = true;
    let statusUnavailable = true;
    let statusNotFoundOnce = false;
    let wrongPair: string | undefined;
    let contributions = 0;
    let starts = 0;
    let rosters = 0;
    const forward: typeof fetch = (input, options) => {
      const url = requestUrl(input);
      if (url.endsWith("/v1/enrollments") && options?.method === "POST") starts += 1;
      if (url.endsWith("/v1/devices")) rosters += 1;
      if (url.endsWith("/status")) {
        if (statusUnavailable)
          return Promise.resolve(
            Response.json(
              { error: { code: "unavailable", message: "service unavailable" } },
              { status: 503 },
            ),
          );
        if (statusNotFoundOnce) {
          statusNotFoundOnce = false;
          return Promise.resolve(
            Response.json(
              { error: { code: "not_found", message: "resource not found" } },
              { status: 404 },
            ),
          );
        }
        if (wrongPair !== undefined)
          return Promise.resolve(Response.json({ step: "active", pair_id: wrongPair }));
      }
      return server.forward(input, options);
    };
    const transport = observePost(
      "reshare_contribution",
      async (request) => {
        const response = await request.send();
        contributions += 1;
        if (!holdContribution) return response;
        if (!response.ok) throw new Error("server did not accept the fixture contribution");
        if (contributions === 2) bothAccepted.resolve();
        await deliver.promise;
        return response;
      },
      forward,
    );
    const donor = {
      ...owner,
      api: server.signed(owner.key, transport),
      rt: { ...owner.rt, transport },
    };
    const attempt = addDevice(
      donor,
      joining.invite,
      "New device",
      "browser",
      controller.signal,
    ).catch((error: unknown) => error);
    try {
      await Promise.race([
        bothAccepted.promise,
        attempt.then(() => {
          throw new Error("contributions were not held");
        }),
      ]);
      // One preflight roster plus the fresh verification for each contribution.
      expect(rosters).toBe(3);
      const retryRows = async () => {
        const snapshot = await snapshotStorage(owner.rt.db);
        return snapshot.filter(([name]) => name === STORES.ops || name === STORES.enrollments);
      };
      const before = await retryRows();
      expect(before.find(([store]) => store === STORES.ops)?.[1].length).toBe(4);
      expect(before.find(([store]) => store === STORES.enrollments)?.[1].length).toBe(2);
      const joined = required(await pollJoining(receiver, joining.attempt), "recipient activated");
      joined.account.key.free();
      controller.abort();
      expect(await attempt).toMatchObject({ name: "AbortError" });
      holdContribution = false;
      deliver.resolve();
      await expect(
        addDevice(donor, joining.invite, "Check again", "browser"),
      ).rejects.toMatchObject({ code: "unavailable" });
      expect(isDeepStrictEqual(await retryRows(), before)).toBe(true);

      statusUnavailable = false;
      const roster = await devices(owner.api);
      wrongPair = required(
        roster.devices.find((entry) => entry.device_key === owner.key.publicKey)?.pairs[0]?.pair_id,
        "donor's active pair",
      );
      await expect(
        addDevice(donor, joining.invite, "Check again", "browser"),
      ).rejects.toMatchObject({ reason: "pending" });
      expect(isDeepStrictEqual(await retryRows(), before)).toBe(true);

      // One lookup returns 404. The other ticket still has mismatched evidence.
      statusNotFoundOnce = true;
      await expect(
        addDevice(donor, joining.invite, "Check again", "browser"),
      ).rejects.toMatchObject({ reason: "pending" });
      expect(statusNotFoundOnce).toBe(false);
      expect(isDeepStrictEqual(await retryRows(), before)).toBe(true);

      wrongPair = undefined;
      await expect(
        addDevice(donor, joining.invite, "Check again", "browser"),
      ).rejects.toMatchObject({ reason: "saved" });
      expect(starts).toBe(2);
      expect(contributions).toBe(2);
      const rows = await retryRows();
      expect(
        [STORES.ops, STORES.enrollments].map(
          (name) => rows.find(([store]) => store === name)?.[1].length,
        ),
      ).toEqual([0, 0]);
      const target = (await devices(owner.api)).devices.find((entry) => entry.device_key === peer);
      expect(target?.state).toBe("active");
      expect(target?.pairs.filter((pair) => pair.state === "active")).toHaveLength(2);
    } finally {
      controller.abort();
      deliver.resolve();
      await attempt;
      joining.attempt.free();
      owner.key.free();
      owner.rt.db.close();
      receiver.db.close();
    }
  },
  25_000,
);

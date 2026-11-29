// oxlint-disable import/max-dependencies, eslint/max-lines-per-function, vitest/no-conditional-in-test -- The fixture selects which HTTP responses to delay and compares both Web Lock orders.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";
import { isDeepStrictEqual } from "node:util";
import { available, launchDeviceServer, requestUrl } from "../account/integration-support.ts";
import { isRecord } from "../api/error.ts";
import { STORES, RegistrationBusy } from "../storage/index.ts";
import { freshFactory, rawPut, snapshotStorage, tab } from "../storage/test-support.ts";
import { addDevice, cancelJoining, pollJoining, startJoining } from "./device-flow.ts";
import { browser, registerOwner, required, stubStorage } from "./flow-support.ts";
import { Registration } from "./registration-flow.ts";

let server: Awaited<ReturnType<typeof launchDeviceServer>>;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(4);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});
beforeEach(stubStorage);
afterEach(() => {
  vi.unstubAllGlobals();
});

function postStart(input: string | URL | Request, options?: RequestInit): boolean {
  return options?.method === "POST" && requestUrl(input).endsWith("/v1/enrollments");
}

test.skipIf(!available)(
  "a recipient destroyed during a box read never confirms storage",
  async () => {
    const owner = await registerOwner(server, 3);
    const arrived = Promise.withResolvers<void>();
    const delayed = Promise.withResolvers<void>();
    const lifetime = new AbortController();
    const transport = vi.fn<typeof fetch>(async (input, options) => {
      const reply = await server.forward(input, options);
      if (requestUrl(input).endsWith("/new-device")) {
        arrived.resolve();
        await delayed.promise;
      }
      return reply;
    });
    const rt = await browser(server, transport);
    const joining = required(await startJoining(rt, undefined, lifetime.signal), "invitation");
    const offer = await addDevice(owner, joining.invite, "Box pending", "browser");
    const pending = pollJoining(rt, joining.attempt).catch((error: unknown) => error);
    try {
      await arrived.promise;
      lifetime.abort();
      await joining.attempt.releaseLease();
      const before = await snapshotStorage(rt.db);
      delayed.resolve();
      expect(await pending).toMatchObject({ name: "AbortError" });
      expect(transport.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(
        0,
      );
      expect(isDeepStrictEqual(await snapshotStorage(rt.db), before)).toBe(true);
    } finally {
      delayed.resolve();
      lifetime.abort();
      await offer.finish();
      joining.attempt.free();
      joining.attempt.key.free();
      owner.key.free();
      owner.rt.db.close();
      rt.db.close();
    }
  },
  20_000,
);

test.skipIf(!available).each([
  [false, 0],
  [true, 1],
] as const)(
  "a destroyed donor stops old start sends and resolves an unknown outcome at the server deadline (committed %s)",
  async (committed, index) => {
    const owner = await registerOwner(server, index);
    const receiver = await browser(server);
    const join = required(await startJoining(receiver), "QR invitation");
    const controller = new AbortController();
    const entered = Promise.withResolvers<void>();
    const responses = Promise.withResolvers<void>();
    const ids: string[] = [];
    let phase: "drop" | "retry" = "drop";
    let calls = 0;
    let observed = 0;
    let clock: number | undefined;
    const transport: typeof fetch = async (input, options) => {
      if (clock !== undefined && requestUrl(input).endsWith("/v1/server")) {
        const result = await server.forward(input, options);
        const info: unknown = await result.json();
        if (!isRecord(info)) throw new Error("unexpected server info");
        return Response.json({ ...info, server_time: clock });
      }
      if (!postStart(input, options)) return server.forward(input, options);
      calls += 1;
      if (phase === "retry") return server.forward(input, options);
      let ticket: Response | undefined;
      if (committed) {
        ticket = await server.forward(input, options);
        const value: unknown = await ticket.clone().json();
        if (!isRecord(value) || typeof value["enrollment_id"] !== "string")
          throw new Error("start was not accepted");
        ids.push(value["enrollment_id"]);
      }
      observed += 1;
      if (observed === 2) entered.resolve();
      // Simulate a transport delivering an old success after the caller has closed.
      await responses.promise;
      if (ticket) return ticket;
      throw new Error("start did not reach the server");
    };
    const donor = {
      ...owner,
      api: server.signed(owner.key, transport),
      rt: { ...owner.rt, transport },
    };
    const previous = addDevice(donor, join.invite, "First", "browser", controller.signal);
    const outcome = previous.catch((error: unknown) => error);
    try {
      await entered.promise;
      controller.abort();
      expect(await outcome).toMatchObject({ name: "AbortError" });
      responses.resolve();
      phase = "retry";
      expect(calls).toBe(2);
      await expect(addDevice(donor, join.invite, "Too soon", "browser")).rejects.toMatchObject({
        reason: "pending",
      });
      expect(calls).toBe(2);

      // Simulate the journal aging by 16 minutes; the POST and list still use
      // the real server. Age its committed tickets to exercise its expiry sweep.
      const { server_time: now } = await owner.api.server();
      clock = now;
      const meta = required(
        (await snapshotStorage(owner.rt.db)).find(([name]) => name === STORES.meta),
        "meta",
      );
      const rows = meta[1].flatMap((key, i) =>
        typeof key === "string" && key.startsWith("qr:") && isRecord(meta[2][i])
          ? [{ key, value: meta[2][i] }]
          : [],
      );
      expect(rows).toHaveLength(2);
      expect(
        rows.every(
          ({ value }) =>
            isRecord(value) && typeof value["ts"] === "number" && value["ticket"] === undefined,
        ),
      ).toBe(true);
      await Promise.all(
        rows.map(({ key, value }) => {
          if (!isRecord(value)) throw new Error("missing journal row");
          return rawPut(owner.rt.db, STORES.meta, key, { ...value, ts: now - 960 });
        }),
      );
      for (const id of ids) server.expireRecoveryEnrollment(id, now - 1);
      await expect(addDevice(donor, join.invite, "At cutoff", "browser")).rejects.toMatchObject({
        reason: "pending",
      });
      expect(calls).toBe(2);
      clock = now - 1;
      await expect(
        addDevice(donor, join.invite, "Clock moved back", "browser"),
      ).rejects.toMatchObject({ reason: "pending" });
      expect(calls).toBe(2);
      clock = now + 1;
      const retry = await addDevice(donor, join.invite, "After", "browser");
      try {
        expect(calls).toBe(4);
        expect(await retry.completed()).toBe(false);
        const joined = required(await pollJoining(receiver, join.attempt), "active device");
        expect(await retry.completed()).toBe(true);
        joined.account.key.free();
      } finally {
        await retry.finish();
      }
    } finally {
      controller.abort();
      responses.resolve();
      await outcome;
      join.attempt.free();
      owner.key.free();
      owner.rt.db.close();
      receiver.db.close();
    }
  },
  25_000,
);

test.skipIf(!available)(
  "a new recipient generation and explicit cancellation leave unrecognized pending IDs alone",
  async () => {
    const owner = await registerOwner(server, 2);
    const transport = vi.fn<typeof fetch>(server.forward);
    const rt = await browser(server, transport);
    const first = required(await startJoining(rt), "original QR");
    const offer = await addDevice(owner, first.invite, "Offered", "browser");
    const calls = () => transport.mock.calls.filter(([, options]) => options?.method === "POST");
    try {
      await first.attempt.releaseLease();
      transport.mockClear();
      // Keep invitation payloads out of failure output if an older build returns one.
      const restarted = await startJoining(rt).then(
        async (unexpected) => {
          if (unexpected !== null) {
            await unexpected.attempt.releaseLease();
            unexpected.attempt.free();
            unexpected.attempt.key.free();
          }
          return "started";
        },
        (error: unknown) => (isRecord(error) ? error["reason"] : "failed"),
      );
      expect(restarted).toBe("pending");
      await expect(cancelJoining(rt, first.attempt.key.publicKey)).rejects.toMatchObject({
        reason: "pending",
      });
      expect(calls()).toHaveLength(0);
      await offer.finish();
      await expect(cancelJoining(rt, first.attempt.key.publicKey)).resolves.toBe("cancelled");
      expect(calls()).toHaveLength(0);
    } finally {
      await offer.finish();
      first.attempt.free();
      first.attempt.key.free();
      owner.key.free();
      owner.rt.db.close();
      rt.db.close();
    }
  },
  20_000,
);

test.skipIf(!available).each(["join", "account"] as const)(
  "real server registration and QR compete for the same lock with %s first",
  async (first) => {
    const factory = freshFactory();
    const original = await browser(server);
    const firstDb = tab(factory);
    const secondDb = tab(factory);
    const transport = vi.fn<typeof fetch>(server.forward);
    const begin = (kind: string, db: typeof firstDb) => {
      const rt = { ...original, db, transport };
      return kind === "join"
        ? startJoining(rt)
        : Registration.start(rt, { kind: "dkg", name: "First" });
    };
    const winner = await begin(first, firstDb);
    try {
      const before = await snapshotStorage(firstDb);
      transport.mockClear();
      await expect(begin(first === "join" ? "account" : "join", secondDb)).rejects.toBeInstanceOf(
        RegistrationBusy,
      );
      expect(transport).not.toHaveBeenCalled();
      expect(isDeepStrictEqual(await snapshotStorage(secondDb), before)).toBe(true);
    } finally {
      if (winner instanceof Registration) await winner.free();
      else if (winner) {
        await winner.attempt.releaseLease();
        winner.attempt.free();
        winner.attempt.key.free();
      }
      original.db.close();
      firstDb.close();
      secondDb.close();
    }
  },
);

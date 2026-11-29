// oxlint-disable import/max-dependencies, vitest/no-conditional-in-test, vitest/no-conditional-expect -- The matrix checks both interrupted and live offers against the real server.
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vite-plus/test";
import { isDeepStrictEqual } from "node:util";
import { KitEnrollment } from "../account/kit.ts";
import {
  available,
  fixtureRecipient,
  launchDeviceServer,
  requestUrl,
} from "../account/integration-support.ts";
import { RegistrationBusy, STORES } from "../storage/index.ts";
import { freshFactory, snapshotStorage, tab } from "../storage/test-support.ts";
import { addDevice, cancelJoining, pollJoining, startJoining } from "./device-flow.ts";
import { browser, registerOwner, required, stubStorage } from "./flow-support.ts";

let server: Awaited<ReturnType<typeof launchDeviceServer>>;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(6, "https://kit.rime.example");
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});
beforeEach(stubStorage);
afterEach(() => {
  vi.unstubAllGlobals();
});

async function retryRowCounts(db: Parameters<typeof snapshotStorage>[0]): Promise<number[]> {
  const rows = await snapshotStorage(db);
  return [STORES.ops, STORES.enrollments].map(
    (name) => rows.find(([store]) => store === name)?.[1].length ?? -1,
  );
}

test.skipIf(!available).each([
  [true, 0],
  [false, 1],
] as const)(
  "kit activation survives closing the donor page, and a completed live offer removes retry material (page closed %s)",
  async (closed, index) => {
    const owner = await registerOwner(server, index);
    const db = tab(freshFactory());
    const key = server.wasm.DeviceKey.generate();
    const recipient = await fixtureRecipient(
      server.wasm,
      db,
      server.signed(key),
      key,
      "recovery_kit",
    );
    const kit = new KitEnrollment(recipient);
    const page = new AbortController();
    const job = await addDevice(owner, recipient.invite(), "Kit", "recovery_kit", page.signal);
    try {
      expect(await retryRowCounts(owner.rt.db)).toEqual([4, 2]);
      if (closed) {
        page.abort();
        await job.finish();
      }
      const file = await kit.activate((bytes) => Promise.resolve(bytes.slice()));
      file.fill(0);
      if (!closed) {
        await job.finish();
      }
      expect(await retryRowCounts(owner.rt.db)).toEqual(closed ? [4, 2] : [0, 0]);
      const rows = await snapshotStorage(owner.rt.db);
      expect(
        rows
          .find(([store]) => store === STORES.meta)?.[1]
          .some((rowKey) => typeof rowKey === "string" && rowKey.startsWith("qr:")),
      ).toBe(false);
    } finally {
      page.abort();
      await job.finish();
      kit.free();
      recipient.free();
      key.free();
      owner.key.free();
      owner.rt.db.close();
      db.close();
    }
  },
  25_000,
);

test.skipIf(!available).each([
  [false, 2],
  [true, 3],
] as const)(
  "an active browser offer cleans retry material and retains it for another owner on failure (interrupted %s)",
  async (interrupt, index) => {
    const owner = await registerOwner(server, index);
    const receiver = await browser(server);
    const join = required(await startJoining(receiver), "QR invitation");
    let failCleanup = false;
    const transport: typeof fetch = (input, options) => {
      if (failCleanup && requestUrl(input).endsWith("/v1/devices"))
        return Promise.reject(new Error("lost cleanup response"));
      return server.forward(input, options);
    };
    const donor = {
      ...owner,
      api: server.signed(owner.key, transport),
      rt: { ...owner.rt, transport },
    };
    const job = await addDevice(donor, join.invite, "Browser", "browser");
    try {
      const joined = required(await pollJoining(receiver, join.attempt), "active device");
      expect(await job.completed()).toBe(true);
      joined.account.key.free();
      expect(await retryRowCounts(owner.rt.db)).toEqual([4, 2]);
      failCleanup = interrupt;
      await expect(job.finish()).resolves.toBeUndefined();
      expect(await retryRowCounts(owner.rt.db)).toEqual(interrupt ? [4, 2] : [0, 0]);
      if (interrupt) {
        failCleanup = false;
        await expect(addDevice(donor, join.invite, "Again", "browser")).rejects.toMatchObject({
          reason: "saved",
        });
        expect(await retryRowCounts(owner.rt.db)).toEqual([0, 0]);
      }
    } finally {
      await job.finish().catch(() => {});
      join.attempt.free();
      owner.key.free();
      owner.rt.db.close();
      receiver.db.close();
    }
  },
  25_000,
);

test.skipIf(!available)(
  "D2 preserves a recorded reservation when its list later returns 401",
  async () => {
    const owner = await registerOwner(server, 4);
    let forgetRecipient = false;
    const transport: typeof fetch = (input, options) =>
      forgetRecipient && requestUrl(input).endsWith("/v1/devices/self/enrollments")
        ? Promise.resolve(Response.json({ error: { code: "unauthorized" } }, { status: 401 }))
        : server.forward(input, options);
    const receiver = await browser(server, transport);
    const join = required(await startJoining(receiver), "QR");
    const job = await addDevice(owner, join.invite, "Browser", "browser");
    try {
      await join.attempt.prepare();
      await join.attempt.releaseLease();
      forgetRecipient = true;
      const reference = await snapshotStorage(receiver.db);
      await expect(cancelJoining(receiver, join.attempt.key.publicKey)).resolves.toBe("checking");
      const after = await snapshotStorage(receiver.db);
      for (const item of [reference, after]) {
        const meta = required(
          item.find(([store]) => store === STORES.meta),
          "meta",
        );
        const ownerIndex = meta[1].indexOf("registration-owner");
        meta[1].splice(ownerIndex, 1);
        meta[2].splice(ownerIndex, 1);
      }
      expect(isDeepStrictEqual(after, reference)).toBe(true);
    } finally {
      await job.finish();
      join.attempt.free();
      join.attempt.key.free();
      owner.key.free();
      owner.rt.db.close();
      receiver.db.close();
    }
  },
  25_000,
);

test.skipIf(!available)(
  "a donor in one tab prevents a recipient operation in a second tab",
  async () => {
    const factory = freshFactory();
    const rt = await browser(server);
    const first = tab(factory);
    const second = tab(factory);
    const owner = await registerOwner(server, 5, { ...rt, db: first });
    const receiver = await browser(server);
    const invitation = required(await startJoining(receiver), "QR");
    const job = await addDevice(owner, invitation.invite, "Other device", "browser");
    const transport = vi.fn<typeof fetch>(server.forward);
    try {
      const before = await snapshotStorage(first);
      await expect(startJoining({ ...rt, db: second, transport })).rejects.toBeInstanceOf(
        RegistrationBusy,
      );
      expect(transport).not.toHaveBeenCalled();
      expect(isDeepStrictEqual(await snapshotStorage(second), before)).toBe(true);
    } finally {
      await job.finish();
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

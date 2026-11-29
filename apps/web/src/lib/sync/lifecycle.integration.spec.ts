import { appendRaw } from "./signed-record-support.ts";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { applyOwnRevocation, devices, revokeDevice } from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  type DeviceServer,
} from "../account/integration-support.ts";
import type { PermissionLog } from "./index.ts";
import { rawGet } from "../storage/test-support.ts";
import { STORES } from "../storage/index.ts";
import {
  current,
  decision,
  dispose,
  owner,
  pair,
  permissions,
  rotate,
  rotationVersion,
} from "./integration-support.ts";
import { LogStore } from "./store.ts";

let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(4);
}, 15000);
afterAll(async () => {
  if (available) await server?.close();
});

type Owner = Awaited<ReturnType<typeof owner>>;

test.skipIf(!available).each([
  { index: 0, name: "a future version", record: { v: 4, kind: "decision" } },
  { index: 1, name: "an unknown kind", record: { v: 1, kind: "future_kind" } },
])(
  "requires an update for $name without applying it",
  async ({ index, record }) => {
    const d1 = await owner(server, index);
    try {
      await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
      const legacy = decision(d1.key.publicKey, "legacy");
      expect(
        await appendRaw(server, d1, d1.account, await current(d1.log), legacy, legacy),
      ).toMatchObject({ result: "appended" });
      const before = await current(d1.log);
      expect(await appendRaw(server, d1, d1.account, before, record)).toMatchObject({
        result: "appended",
      });
      expect(await d1.reopen().catchUp()).toEqual({
        result: "unavailable",
        reason: "update_required",
      });
      expect((await new LogStore(scope(d1)).read())?.head).toEqual(before.head);
    } finally {
      dispose(d1);
    }
  },
  30000,
);

const scope = (device: Owner) => ({
  db: device.db,
  origin: server.signed(device.key).origin,
  accountId: device.account,
  deviceKey: device.key.publicKey,
});

test.skipIf(!available)(
  "forgotten device state cannot be restored by an in-flight catch-up",
  async () => {
    const d1 = await owner(server, 2);
    const d2 = await pair(server, d1.account, d1, d1.anchor);
    try {
      await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
      expect(await d1.log.issueBunkerSecret(await current(d1.log))).toMatchObject({
        result: "appended",
      });
      const before = await current(d1.log);
      const row = new LogStore(scope(d1));
      expect(await row.readCandidate()).toHaveProperty("candidate");
      expect((await row.read())?.state?.secrets.size).toBe(1);
      const remaining = await current(d2.log);

      const known = await devices(server.signed(d1.key));
      const { pending, release } = await pauseCatchUp(d1);
      try {
        await revokeDevice(server.signed(d2.key), d1.key.publicKey);
        const apply = () => applyOwnRevocation(server.wasm, d1.db, server.signed(d1.key), known);
        expect((await apply()).applied).toBe(true);
        expect((await apply()).applied).toBe(true);
      } finally {
        release();
      }
      expect(await pending).toEqual({ result: "unavailable", reason: "revoked" });
      await Promise.all(
        ["log", "rotation"].map((slot) =>
          expect(
            rawGet(d1.db, STORES.permissionLog, [
              scope(d1).origin,
              d1.account,
              d1.key.publicKey,
              slot,
            ]),
          ).resolves.toBeUndefined(),
        ),
      );
      expect(
        await d1.log.appendDecision(before, decision(d1.key.publicKey, "after-revoked")),
      ).toEqual({ result: "unavailable", reason: "revoked" });
      expect((await current(d2.log)).head).toEqual(remaining.head);
    } finally {
      dispose(d1, d2);
    }
  },
  30000,
);

async function pauseCatchUp(
  device: Owner,
): Promise<{ pending: ReturnType<PermissionLog["catchUp"]>; release: () => void }> {
  const entered = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const reader = device.reopen(async (input, options) => {
    const response = await server.forward(input, options);
    entered.resolve();
    await released.promise;
    return response;
  });
  const pending = reader.catchUp();
  await Promise.race([
    entered.promise,
    pending.then(() => {
      throw new Error("did not fetch");
    }),
  ]);
  return { pending, release: released.resolve };
}

test.skipIf(!available)(
  "distinguishes invalid caller inputs from a failed verification",
  async () => {
    const d1 = await owner(server, 3);
    const client = d1.key.publicKey;
    try {
      const version = await rotationVersion(d1.log, client);
      expect(await d1.log.rotateEpoch(-1)).toEqual({
        result: "invalid_request",
        reason: "member_version",
      });
      expect(await d1.log.rotateEpoch(version, new Uint8Array())).toEqual({
        result: "invalid_request",
        reason: "recovery_grant",
      });
      await rotate(d1.log, version);
      const snapshot = await current(d1.log);
      expect(
        await d1.reopen().appendDecision(snapshot, decision(client, "foreign-snapshot")),
      ).toEqual({ result: "invalid_request", reason: "snapshot" });
      const oversized = decision(client, "oversized", {
        kind: "connect",
        permissions: {
          ...permissions,
          kinds: Array.from({ length: 300 }, () => ({ from: 1, to: 1 })),
        },
      });
      expect(await d1.log.appendDecision(snapshot, oversized)).toEqual({
        result: "invalid_request",
        reason: "size",
      });
      expect(await d1.log.catchUp(-1)).toEqual({
        result: "invalid_request",
        reason: "minimum_seq",
      });
      expect(await d1.log.catchUp(snapshot.head.seq + 1)).toEqual({
        result: "unavailable",
        reason: "verification",
      });
    } finally {
      dispose(d1);
    }
  },
  30000,
);

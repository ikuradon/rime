import { afterAll, assert, beforeAll, expect, test, vi } from "vite-plus/test";
import {
  available,
  launchDeviceServer,
  type DeviceServer,
} from "../account/integration-support.ts";
import { revokeDevice } from "../account/index.ts";
import { decide } from "../policy/index.ts";
import { freshFactory, seedDevice, seedAccount, tab } from "../storage/test-support.ts";
import {
  append,
  current,
  decision,
  dispose,
  owner,
  pair,
  permissions,
  rotate,
  rotationVersion,
  signRequest,
} from "./integration-support.ts";

// Preserve the API 1 fixtures when exercising product entry points.
vi.hoisted(() => {
  vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "1");
});

let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(4);
}, 15000);
afterAll(async () => {
  if (available) await server?.close();
});

test.skipIf(!available)(
  "two devices agree on decisions, rebase after behind and resolve tag_taken",
  async () => {
    const d1 = await owner(server, 0);
    const d2 = await pair(server, d1.account, d1, d1.anchor);
    try {
      const client = d1.key.publicKey;
      const connect = decision(client, "connect", { kind: "connect", permissions });
      const version = await rotationVersion(d1.log, client);
      await rotate(d1.log, version);
      const [before, same] = await Promise.all([current(d1.log), current(d2.log)]);
      const appended = await d1.log.appendDecision(before, connect);
      expect(appended).toMatchObject({ result: "appended" });
      expect(await d2.log.appendDecision(same, decision(client, "different"))).toMatchObject({
        result: "behind",
      });
      expect(await d2.log.appendDecision(same, connect)).toMatchObject({
        result: "tag_taken",
        collision: { kind: "record", record: connect },
      });
      expect(decide((await current(d2.log)).clients.get(client), signRequest)).toMatchObject({
        kind: "deny",
      });

      await append(d2.log, { kind: "confirm", jobId: connect.jobId });
      expect(decide((await current(d1.log)).clients.get(client), signRequest)).toEqual({
        kind: "allow",
      });
      const offline = d1.reopen(() => Promise.reject(new Error("network unavailable")));
      expect(await offline.catchUp()).toEqual({ result: "unavailable", reason: "transport" });

      await append(d1.log, decision(client, "logout", { kind: "logout" }));
      expect(decide((await current(d2.log)).clients.get(client), signRequest)).toMatchObject({
        kind: "deny",
      });
    } finally {
      dispose(d1, d2);
    }
  },
  30000,
);

test.skipIf(!available)(
  "logout wins over late confirmation before and across a checkpoint after restart",
  async () => {
    const d1 = await owner(server, 1);
    const d2 = await pair(server, d1.account, d1, d1.anchor);
    try {
      const client = d1.key.publicKey;
      await rotate(d1.log, await rotationVersion(d1.log, client));
      const same = decision(client, "connect-1", { kind: "connect", permissions });
      await append(d1.log, same);
      await append(d2.log, decision(client, "logout-1", { kind: "logout" }));
      await append(d1.log, { kind: "confirm", jobId: same.jobId });
      expect(decide((await current(d2.reopen())).clients.get(client), signRequest)).toMatchObject({
        kind: "deny",
      });

      const cross = decision(client, "connect-2", { kind: "connect", permissions });
      const origin = await append(d1.log, cross);
      await append(d2.log, decision(client, "logout-2", { kind: "logout" }));
      const d3 = await pair(server, d1.account, d1, (await current(d1.log)).anchor);
      try {
        expect(await d3.log.catchUp()).toEqual({ result: "unavailable", reason: "no_epoch_keys" });
        await rotate(d2.log, await rotationVersion(d2.log, client));
        expect((await current(d3.log)).pending.get(cross.jobId)?.originSeq).toBe(origin.seq);
        await append(d1.log, { kind: "confirm", jobId: cross.jobId });
        d3.db.close();
        const reopened = d3.reopen();
        const restarted = await current(reopened);
        expect(restarted.pending.has(cross.jobId)).toBe(false);
        expect(decide(restarted.clients.get(client), signRequest)).toMatchObject({ kind: "deny" });
        expect(await reopened.appendDecision(restarted, cross)).toMatchObject({
          result: "tag_taken",
          collision: { kind: "checkpoint", requests: [{ currentJobId: cross.jobId }] },
        });
      } finally {
        dispose(d3);
      }
    } finally {
      dispose(d1, d2);
    }
  },
  30000,
);

test.skipIf(!available)(
  "bunker secret is consumed once across devices and a revoked device loses the next epoch",
  async () => {
    const d1 = await owner(server, 2);
    const d2 = await pair(server, d1.account, d1, d1.anchor);
    try {
      const client = d1.key.publicKey;
      await rotate(d1.log, await rotationVersion(d1.log, client));
      const issued = await d1.log.issueBunkerSecret(await current(d1.log));
      expect(issued.result).toBe("appended");
      assert(issued.result === "appended");
      const d2Before = await current(d2.log);
      expect(d2Before.secrets.has(issued.secret)).toBe(true);
      const consume = {
        ...decision(client, "connect-once", { kind: "connect", permissions }),
        consumeSecret: issued.secret,
      };
      await append(d2.log, consume);
      expect(
        await d1.log.appendDecision(await current(d1.log), {
          ...consume,
          requestId: "different-id",
        }),
      ).toMatchObject({ result: "tag_taken", collision: { kind: "record", record: consume } });

      await revokeDevice(server.signed(d1.key), d2.key.publicKey);
      const next = await rotate(d1.log, await rotationVersion(d1.log, client));
      expect(await d2.reopen().catchUp(next.seq)).toMatchObject({ result: "unavailable" });
      expect(
        await d1.log.appendDecision(await current(d1.log), {
          ...consume,
          requestId: "after-rotation",
        }),
      ).toEqual({ result: "invalid_secret" });
    } finally {
      dispose(d1, d2);
    }
  },
  30000,
);

test.skipIf(!available)(
  "a kit file opens a checkpoint from a different publisher and keeps the later revocation",
  async () => {
    const d1 = await owner(server, 3);
    const d2 = await pair(server, d1.account, d1, d1.anchor);
    try {
      const client = d1.key.publicKey;
      await rotate(d1.log, await rotationVersion(d1.log, client));
      const request = decision(client, "kit-connect", { kind: "connect", permissions });
      await append(d1.log, request);
      await append(d1.log, { kind: "confirm", jobId: request.jobId });
      const kit = await pair(
        server,
        d1.account,
        d1,
        (await current(d1.log)).anchor,
        "recovery_kit",
      );
      try {
        await rotate(d2.log, await rotationVersion(d2.log, client));
        const { seq } = await append(d2.log, decision(client, "kit-logout", { kind: "logout" }));
        const cleanDb = tab(freshFactory());
        await seedDevice(cleanDb, kit.key.publicKey, kit.key.export());
        await seedAccount(cleanDb, kit.key.publicKey, d1.account);
        try {
          const recovered = await current(kit.reopen(undefined, cleanDb), seq);
          expect(decide(recovered.clients.get(client), signRequest)).toMatchObject({
            kind: "deny",
          });
        } finally {
          cleanDb.close();
        }
      } finally {
        dispose(kit);
      }
    } finally {
      dispose(d1, d2);
    }
  },
  30000,
);

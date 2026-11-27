import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { devices, revokeDevice } from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "../account/integration-support.ts";
import { dispose, owner, pair } from "./integration-support.ts";
import { publishMembership } from "./membership.ts";
import { wasmForSync } from "./signed-record-support.ts";

let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(2);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});

test.skipIf(!available)(
  "periodic membership catch-up probes only when the roster changes",
  async () => {
    const d1 = await owner(server, 0);
    try {
      const calls: string[] = [];
      const api = server.signed(d1.key, (input, init) => {
        calls.push(`${init?.method} ${new URL(requestUrl(input)).pathname}`);
        return server.forward(input, init);
      });
      const options = {
        wasm: await wasmForSync(),
        db: d1.db,
        key: d1.key,
        accountId: d1.account,
        anchor: d1.anchor,
        api,
      };
      await publishMembership(options);
      calls.length = 0;
      const roster = await devices(api);
      await publishMembership({ ...options, roster });
      expect(calls).toContainEqual(expect.stringMatching(/^GET \/v1\/sync\/records\/after\//u));
      expect(calls).not.toContain("POST /v1/sync/records");

      const d2 = await pair(server, d1.account, d1, d1.anchor);
      try {
        calls.length = 0;
        const changed = await devices(api);
        expect((await publishMembership({ ...options, roster: changed })).members).toContain(
          d2.key.publicKey,
        );
        expect(calls).toContain("POST /v1/sync/records");
      } finally {
        dispose(d2);
      }
    } finally {
      dispose(d1);
    }
  },
  30_000,
);

test.skipIf(!available)(
  "periodic publication recovers an add and revoke missed between polls",
  async () => {
    const a = await owner(server, 1);
    try {
      const calls: string[] = [];
      const api = server.signed(a.key, (input, init) => {
        calls.push(`${init?.method} ${new URL(requestUrl(input)).pathname}`);
        return server.forward(input, init);
      });
      const options = {
        wasm: await wasmForSync(),
        db: a.db,
        key: a.key,
        accountId: a.account,
        anchor: a.anchor,
        api,
      };
      const initial = await publishMembership(options);
      const b = await pair(server, a.account, a, a.anchor);
      try {
        await revokeDevice(api, b.key.publicKey);
        const roster = await devices(api);
        expect(roster.devices).toContainEqual(
          expect.objectContaining({
            device_key: b.key.publicKey,
            state: "revoked",
          }),
        );
        const repaired = await publishMembership({ ...options, roster });
        expect(repaired.members).toEqual(initial.members);
        expect(repaired.head.seq).toBeGreaterThan(initial.head.seq);
        calls.length = 0;
        await publishMembership({ ...options, roster: await devices(api) });
        expect(calls).not.toContain("POST /v1/sync/records");
      } finally {
        dispose(b);
      }
    } finally {
      dispose(a);
    }
  },
  30_000,
);

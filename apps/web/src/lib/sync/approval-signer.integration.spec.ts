import { expect, test } from "vite-plus/test";
import { available, launchDeviceServer } from "../account/integration-support.ts";
import { current, dispose, owner, rotate, rotationVersion } from "./integration-support.ts";
import { openPermissionLog } from "./log.ts";
import { appendRaw, wasmForSync } from "./signed-record-support.ts";
import type { SessionApproval } from "./types.ts";

test.skipIf(!available)(
  "catch-up with verified B rejects a different v3 settings approval on disk or on the wire",
  async () => {
    const server = await launchDeviceServer(1);
    try {
      const device = await owner(server, 0);
      try {
        await rotate(device.log, await rotationVersion(device.log, device.key.publicKey));
        const snapshot = await current(device.log);
        const wasm = await wasmForSync();
        const b = "a1".repeat(32);
        const approval: SessionApproval = {
          kind: "approve_session",
          signerKey: b,
          client: "b2".repeat(32),
          operationId: "c3".repeat(32),
          expectedGeneration: 1,
          effect: { kind: "reauthorize", permissionsV2: { signKinds: [1], crypto: [] } },
        };
        expect(
          await appendRaw(
            server,
            device,
            device.account,
            snapshot,
            { ...approval, v: 3 },
            approval,
          ),
        ).toMatchObject({ result: "appended" });
        const options = {
          wasm,
          api: server.signed(device.key),
          key: device.key,
          accountId: device.account,
          anchor: device.anchor,
          db: device.db,
        };
        const wrong = openPermissionLog({ ...options, signerKey: "d4".repeat(32) });
        const refused = { result: "unavailable", reason: "verification" };
        await expect(wrong.catchUp()).resolves.toEqual(refused);
        const correct = openPermissionLog({ ...options, signerKey: b });
        expect((await current(correct)).pending.get(approval.operationId)?.record).toEqual(
          approval,
        );
        await expect(wrong.catchUp()).resolves.toEqual(refused);
      } finally {
        dispose(device);
      }
    } finally {
      await server.close();
    }
  },
  30_000,
);

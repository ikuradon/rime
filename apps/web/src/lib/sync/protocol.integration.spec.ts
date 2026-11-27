// oxlint-disable eslint/max-lines-per-function -- the server fixture and its signed traffic share one lifetime
import { expect, test } from "vite-plus/test";
import type { SyncRecords } from "@rime/api-types";
import { available, launchDeviceServer } from "../account/integration-support.ts";
import { ApiClient } from "../api/index.ts";
import { current, dispose, owner, rotate, rotationVersion } from "./integration-support.ts";
import { openPermissionLog } from "./log.ts";
import { displayHash } from "./shared-wire.ts";
import { wasmForSync } from "./signed-record-support.ts";
import type { ApprovalPending } from "./shared-types.ts";

test.skipIf(!available)(
  "requires an explicit protocol 2 header for a signed read on the shared server",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const device = await owner(server, 0);
      try {
        const legacy = server.signed(device.key);
        const shared = new ApiClient(server.publicOrigin, device.key, server.forward, undefined, 2);
        await expect(legacy.server()).rejects.toMatchObject({ code: "invalid_response" });
        await expect(shared.server()).resolves.toMatchObject({ api_version: 2 });
        const target = "/v1/sync/records/after/0";
        await expect(legacy.request("GET", target)).rejects.toMatchObject({ code: "unavailable" });
        await expect(
          shared.withRequestTimeout(5_000).request<SyncRecords>("GET", target),
        ).resolves.toMatchObject({ records: [], head: { seq: 0 } });
        const wasm = await wasmForSync();
        const log = openPermissionLog({
          wasm,
          api: shared,
          key: device.key,
          accountId: device.account,
          anchor: device.anchor,
          db: device.db,
        });
        await rotate(log, await rotationVersion(log, device.key.publicKey));
        const display = { method: "ping", appName: "private app title" };
        const pending: ApprovalPending = {
          kind: "approval_pending",
          approvalFence: 2,
          client: device.key.publicKey,
          jobId: "ab".repeat(32),
          requestId: "private request ID",
          requestHash: "cd".repeat(32),
          display,
          displayHash: displayHash(display),
          expiryResponseEventId: "ef".repeat(32),
          validUntilMax: shared.now() + 300,
        };
        const snapshot = await current(log);
        await expect(log.appendApproval?.(snapshot, pending)).resolves.toMatchObject({
          result: "appended",
        });
        const response = await shared.request<SyncRecords>(
          "GET",
          `/v1/sync/records/after/${snapshot.head.seq}`,
        );
        expect(JSON.stringify(response)).not.toContain(pending.requestId);
        expect(JSON.stringify(response)).not.toContain(display.appName);
        const verified = await current(log);
        expect(verified.shared?.pendingApprovals.get(`${pending.jobId}:2`)).toMatchObject({
          record: pending,
          originSeq: verified.head.seq,
          author: device.key.publicKey,
        });
      } finally {
        dispose(device);
      }
    } finally {
      await server.close();
    }
  },
  30_000,
);

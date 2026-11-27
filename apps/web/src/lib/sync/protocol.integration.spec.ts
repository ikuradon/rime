// oxlint-disable eslint/max-lines-per-function -- the server fixture and its signed traffic share one lifetime
import { assert, expect, test } from "vite-plus/test";
import type { SyncRecords } from "@rime/api-types";
import { available, launchDeviceServer, requestUrl } from "../account/integration-support.ts";
import { ApiClient } from "../api/index.ts";
import { isRecord } from "../api/error.ts";
import { current, dispose, owner, rotate, rotationVersion } from "./integration-support.ts";
import { openPermissionLog } from "./log.ts";
import { displayHash } from "./shared-wire.ts";
import { wasmForSync } from "./signed-record-support.ts";
import type { ApprovalPending } from "./shared-types.ts";

function observeAppend(forward: typeof fetch, posted: unknown[]): typeof fetch {
  return (input, options) => {
    if (
      requestUrl(input).endsWith("/v1/sync/records") &&
      options?.method === "POST" &&
      options.body instanceof Uint8Array
    )
      posted.push(JSON.parse(new TextDecoder().decode(options.body)));
    return forward(input, options);
  };
}

test.skipIf(!available)(
  "shared server requires protocol 2 and accepts an encrypted append with suppress_push",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const device = await owner(server, 0);
      try {
        const legacy = server.signed(device.key);
        const posted: unknown[] = [];
        const transport = observeAppend(server.forward, posted);
        const shared = new ApiClient(server.publicOrigin, device.key, transport, undefined, 2);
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
        posted.length = 0;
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
          seq: snapshot.head.seq + 1,
        });
        expect(posted).toHaveLength(1);
        const [body] = posted;
        assert(isRecord(body));
        assert(isRecord(body["record"]));
        expect(Object.keys(body).toSorted()).toEqual(["op_id", "record", "suppress_push"]);
        expect(body).toMatchObject({
          suppress_push: true,
          record: { header: { seq: snapshot.head.seq + 1 } },
        });
        expect(typeof body["op_id"]).toBe("string");
        expect(typeof body["record"]["ciphertext"]).toBe("string");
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

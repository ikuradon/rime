// oxlint-disable eslint/max-lines-per-function, import/max-dependencies -- the server fixture and its signed traffic share one lifetime
import { assert, expect, test } from "vite-plus/test";
import type { SyncRecords } from "@rime/api-types";
import { available, launchDeviceServer, requestUrl } from "../account/integration-support.ts";
import { ApiClient } from "../api/index.ts";
import { isRecord } from "../api/error.ts";
import {
  append,
  current,
  decision,
  dispose,
  owner,
  rotate,
  rotationVersion,
} from "./integration-support.ts";
import { freshFactory, seedAccount, seedDevice, tab } from "../storage/test-support.ts";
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
        const legacy = new ApiClient(server.publicOrigin, 1, device.key, server.forward);
        const posted: unknown[] = [];
        const transport = observeAppend(server.forward, posted);
        const shared = new ApiClient(server.publicOrigin, 2, device.key, transport);
        await expect(legacy.server()).rejects.toMatchObject({ code: "protocol_mismatch" });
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

/** A transport that answers `/v1/sync/*` with a plain 503 while `fault.refuse` holds. */
function refusing(fault: { refuse: boolean }, server: { forward: typeof fetch }): typeof fetch {
  return (input, init) =>
    fault.refuse && requestUrl(input).includes("/v1/sync/")
      ? Promise.resolve(Response.json({ error: { code: "unavailable" } }, { status: 503 }))
      : server.forward(input, init);
}

test.skipIf(!available)(
  "a log read refused for a switched API version is diagnosed as an update, not as transport (L118 L3)",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const device = await owner(server, 0);
      try {
        const wasm = await wasmForSync();
        const open = (api: ApiClient) =>
          openPermissionLog({
            wasm,
            api,
            key: device.key,
            accountId: device.account,
            anchor: device.anchor,
            db: device.db,
          });
        const shared = new ApiClient(server.publicOrigin, 2, device.key, server.forward);
        const saved = await rotate(
          open(shared),
          await rotationVersion(open(shared), device.key.publicKey),
        );
        // A page or SW built for API 1 that started before the server switched: its log read
        // never calls GET /v1/server and the server refuses `/v1/sync/*` with `unavailable`.
        const stale = open(new ApiClient(server.publicOrigin, 1, device.key, server.forward));
        await expect(stale.catchUp()).resolves.toEqual({
          result: "unavailable",
          reason: "update_required",
        });
        expect(stale.diagnostic?.()).toMatchObject({
          protocol: 1,
          reason: "protocol_mismatch",
          verifiedHead: saved,
        });
        // A plain 503 with a matching server version stays a transport stop.
        const fault = { refuse: true };
        const flaky = open(
          new ApiClient(server.publicOrigin, 2, device.key, refusing(fault, server)),
        );
        await expect(flaky.catchUp()).resolves.toEqual({
          result: "unavailable",
          reason: "transport",
        });
        expect(flaky.diagnostic?.()).toMatchObject({ protocol: 2, reason: "transport" });
        fault.refuse = false;
        await expect(flaky.catchUp()).resolves.toMatchObject({ result: "current" });
        expect(flaky.diagnostic?.()).toBeUndefined();
      } finally {
        dispose(device);
      }
    } finally {
      await server.close();
    }
  },
  30_000,
);

/**
 * Counts `GET /v1/server`, and while `fault.tamper` holds, breaks the signature of record `seq` in the
 * read responses (a genuine record the reader must refuse).
 */
function tamperingSignature(
  server: { forward: typeof fetch },
  seq: number,
  fault: { tamper: boolean },
  asked: string[],
): typeof fetch {
  return async (input, init) => {
    const path = new URL(requestUrl(input)).pathname;
    if (path === "/v1/server") asked.push(path);
    const reply = await server.forward(input, init);
    if (!fault.tamper || !path.startsWith("/v1/sync/records/after/") || !reply.ok) return reply;
    // oxlint-disable-next-line typescript/no-unsafe-assignment -- genuine server response
    const page: SyncRecords = await reply.json();
    for (const entry of page.records)
      if (entry.kind === "record" && entry.record.header.seq === seq)
        entry.record.header.sig = "0".repeat(128);
    return Response.json(page);
  };
}

test.skipIf(!available)(
  "the L3 diagnosis changes no accept or reject: the same reads give the same results, and the version is asked only after an HTTP unavailable",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    try {
      const device = await owner(server, 0);
      const copy = tab(freshFactory());
      try {
        const wasm = await wasmForSync();
        const writer = openPermissionLog({
          wasm,
          api: new ApiClient(server.publicOrigin, 2, device.key, server.forward),
          key: device.key,
          accountId: device.account,
          anchor: device.anchor,
          db: device.db,
        });
        await rotate(writer, await rotationVersion(writer, device.key.publicKey));
        const written = await append(writer, decision(device.key.publicKey, "L3 acceptance"));
        // A second store of the same device reads the chain from its anchor through a counting transport.
        await seedDevice(copy, device.key.publicKey, device.key.export());
        await seedAccount(copy, device.key.publicKey, device.account);
        const asked: string[] = [];
        const fault = { tamper: true };
        const transport = tamperingSignature(server, written.seq, fault, asked);
        const reader = openPermissionLog({
          wasm,
          api: new ApiClient(server.publicOrigin, 2, device.key, transport),
          key: device.key,
          accountId: device.account,
          anchor: device.anchor,
          db: copy,
        });
        // Rejected: a record with a broken signature stops the read as `verification`, as before L3,
        // and the diagnosis never asks the server's version (only an HTTP `unavailable` does).
        await expect(reader.catchUp(written.seq)).resolves.toEqual({
          result: "unavailable",
          reason: "verification",
        });
        expect(reader.diagnostic?.()).toMatchObject({ reason: "verification" });
        expect(asked).toEqual([]);
        // Accepted: the same chain without the fault is read to the same head, with no version request.
        fault.tamper = false;
        const accepted = await reader.catchUp(written.seq);
        assert(accepted.result === "current");
        expect(accepted.snapshot.head).toEqual((await current(writer)).head);
        expect(reader.diagnostic?.()).toBeUndefined();
        expect(asked).toEqual([]);
      } finally {
        copy.close();
        dispose(device);
      }
    } finally {
      await server.close();
    }
  },
  30_000,
);

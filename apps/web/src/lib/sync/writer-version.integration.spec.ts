// oxlint-disable vitest/no-conditional-in-test -- inspect and selectively interrupt fixture requests
// oxlint-disable import/max-dependencies, eslint/max-lines-per-function -- signed log, membership, and recovery use the real server fixture
import { currentSyncRules, type SyncRecords } from "@rime/api-types";
import { assert, expect, test, vi } from "vite-plus/test";
import { devices } from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "../account/integration-support.ts";
import { ApiClient } from "../api/index.ts";
import { current, dispose, owner, pair, rotationVersion } from "./integration-support.ts";
import { openPermissionLog } from "./log.ts";
import { publishMembership } from "./membership.ts";
import { beginRecovery, createKit, device } from "./recovery.integration-support.ts";
import { appendRaw, wasmForSync } from "./signed-record-support.ts";
import { LogStore } from "./store.ts";
import type { SessionApproval } from "./types.ts";
import { updateRequired } from "./wire.ts";

// Preserve the API 1 fixtures when exercising product entry points.
vi.hoisted(() => {
  vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "1");
});

function approval(signerKey: string): SessionApproval {
  return {
    kind: "approve_session",
    signerKey,
    client: "a1".repeat(32),
    operationId: "b2".repeat(32),
    expectedGeneration: 1,
    effect: { kind: "reauthorize", permissionsV2: { signKinds: [1], crypto: [] } },
  };
}

function sharedMode(server: DeviceServer): DeviceServer {
  return {
    ...server,
    signed: (key, fetcher) => new ApiClient(server.publicOrigin, 2, key, fetcher ?? server.forward),
  };
}

test.skipIf(!available)(
  "API 2 reads a v3 approval but membership and direct rotation leave the head and candidate unchanged",
  async () => {
    const server = sharedMode(
      await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" }),
    );
    try {
      const first = await owner(server, 0);
      try {
        const calls: string[] = [];
        const api = server.signed(first.key, (input, options) => {
          calls.push(`${options?.method} ${new URL(requestUrl(input)).pathname}`);
          return server.forward(input, options);
        });
        const { signer_key: signerKey } = await devices(api);
        const options = {
          api,
          wasm: await wasmForSync(),
          key: first.key,
          db: first.db,
          accountId: first.account,
          anchor: first.anchor,
          signerKey,
        };
        const initial = await publishMembership(options);
        expect(initial.head.seq).toBe(1);
        const log = openPermissionLog(options);
        const record = approval(signerKey);
        expect(
          await appendRaw(
            server,
            first,
            first.account,
            await current(log),
            { ...record, v: 3 },
            record,
          ),
        ).toMatchObject({ result: "appended", seq: 2 });
        const snapshot = await current(log);
        expect(snapshot.pending.get(record.operationId)?.record).toEqual(record);
        expect(snapshot.writeBlocked).toBe("update_required");
        expect(log.diagnostic?.()).toMatchObject({
          verifiedHead: snapshot.head,
          reason: "update_required",
        });
        const second = await pair(server, first.account, first, snapshot.anchor);
        try {
          const store = new LogStore({
            ...options,
            origin: api.origin,
            deviceKey: first.key.publicKey,
          });
          const saved = await store.readCandidate();
          assert(saved?.candidate !== undefined);
          calls.length = 0;
          await expect(publishMembership(options)).rejects.toBe(updateRequired);
          await expect(
            log.rotateEpoch(saved.candidate.publish.member_version + 1),
          ).resolves.toEqual({ result: "unavailable", reason: "update_required" });
          expect(calls.filter((call) => call.startsWith("POST"))).toEqual([]);
          expect(await store.readCandidate()).toEqual(saved);
          expect(
            await api.request<SyncRecords>("GET", `/v1/sync/records/after/${snapshot.head.seq}`),
          ).toMatchObject({ head: snapshot.head, records: [] });
        } finally {
          dispose(second);
        }
      } finally {
        dispose(first);
      }
    } finally {
      await server.close();
    }
  },
  30_000,
);

test.skipIf(!available)(
  "a legacy kit refuses to export a capsule with a v3 approval and remains active",
  async () => {
    const server = await launchDeviceServer(1, "https://kit.rime.example");
    try {
      const first = await owner(server, 0);
      try {
        const kit = await createKit(server, first);
        try {
          const api = server.signed(first.key);
          const { signer_key: signerKey } = await devices(api);
          const record = approval(signerKey);
          expect(
            await appendRaw(
              server,
              first,
              first.account,
              await current(first.log),
              { ...record, v: 3 },
              record,
            ),
          ).toMatchObject({ result: "appended" });
          const before = (await current(first.log)).head;
          const attempt = await beginRecovery(server, kit.file);
          try {
            await attempt.browser.activate();
            await expect(attempt.kit.handoff()).rejects.toBe(updateRequired);
            expect(device(await devices(api), kit.key)?.state).toBe("active");
            expect(
              await api.request<SyncRecords>("GET", `/v1/sync/records/after/${before.seq}`),
            ).toMatchObject({ head: before, records: [] });
          } finally {
            attempt.browser.free();
            attempt.kit.free();
            attempt.web.close();
            attempt.kitDb.close();
          }
        } finally {
          kit.file.fill(0);
        }
      } finally {
        dispose(first);
      }
    } finally {
      await server.close();
    }
  },
  30_000,
);

test.skipIf(!available)(
  "replaces a saved API 2 checkpoint with no rules mark before uploading it",
  async () => {
    const server = await launchDeviceServer(1, undefined, { RIME_JOB_PROTOCOL: "shared" });
    const writer = await owner(server, 0);
    try {
      const sent: { candidate: unknown; rules: unknown }[] = [];
      const api = server.signed(writer.key, (input, init) => {
        const path = new URL(requestUrl(input)).pathname;
        if (init?.method === "POST" && path === "/v1/sync/epochs") {
          assert(init.body instanceof Uint8Array);
          // oxlint-disable-next-line typescript/no-unsafe-assignment -- inspect the serialized outgoing test request
          const body: { candidate: unknown; checkpoint: { rules_id?: unknown } } = JSON.parse(
            new TextDecoder().decode(init.body),
          );
          sent.push({ candidate: body.candidate, rules: body.checkpoint.rules_id });
        }
        return server.forward(input, init);
      });
      const wasm = await wasmForSync();
      const options = {
        api,
        wasm,
        db: writer.db,
        key: writer.key,
        accountId: writer.account,
        anchor: writer.anchor,
      };
      const old = openPermissionLog({
        ...options,
        api: server.signed(writer.key, (input, init) =>
          init?.method === "POST" && requestUrl(input).endsWith("/v1/sync/epochs")
            ? Promise.reject(new Error("old page closed before publication"))
            : server.forward(input, init),
        ),
        wasm: {
          ...wasm,
          sealCheckpoint(key, keys, { rules_id: _rules, ...draft }, ...rest) {
            return wasm.sealCheckpoint(key, keys, draft, ...rest);
          },
        },
      });
      const version = await rotationVersion(old, writer.key.publicKey);
      expect(await old.rotateEpoch(version)).toEqual({
        result: "unavailable",
        reason: "transport",
      });
      const store = new LogStore({
        ...options,
        origin: api.origin,
        deviceKey: writer.key.publicKey,
      });
      const saved = (await store.readCandidate())?.candidate;
      assert(saved !== undefined);
      expect(saved.publish.checkpoint.rules_id).toBeUndefined();

      await expect(openPermissionLog(options).rotateEpoch(version)).resolves.toMatchObject({
        result: "published",
      });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.candidate).not.toBe(saved.publish.candidate);
      expect(sent[0]?.rules).toBe(currentSyncRules().rules_id);
    } finally {
      dispose(writer);
      await server.close();
    }
  },
  15000,
);

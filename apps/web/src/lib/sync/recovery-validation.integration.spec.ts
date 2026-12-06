// oxlint-disable import/max-dependencies, eslint/max-lines -- Exercises complete kit and receiver traffic with the signed-log fixture.
import { afterAll, assert, beforeAll, expect, test, vi } from "vite-plus/test";
import { cancelRevocation, devices, recoverySource, revokeDevice } from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "../account/integration-support.ts";
import { RecoveryKit } from "../account/recovery-kit.ts";
import { current, dispose, owner } from "./integration-support.ts";
import {
  beginRecovery,
  createKit,
  device,
  emptyDb,
  recover,
  wasmOf,
} from "./recovery.integration-support.ts";
import type { SyncRecords } from "@rime/api-types";
import { appendRaw } from "./signed-record-support.ts";
import { openPermissionLog } from "./log.ts";
import { publishMembership } from "./membership.ts";
import { unverifiedLogBasis, verifyLogBasis } from "./log-basis.ts";
import { LogStore } from "./store.ts";
import type { SessionApproval } from "./types.ts";
import { encodeLogRecord, updateRequired } from "./wire.ts";
import { serverInfo } from "../api/test-support.ts";

// Preserve the API 1 fixtures when exercising product entry points.
vi.hoisted(() => {
  vi.stubEnv("VITE_RIME_JOB_PROTOCOL", "1");
});

const allowedOrigin = "https://kit.rime.example";
let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(11, allowedOrigin);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});

const wrongB: SessionApproval = {
  kind: "approve_session",
  signerKey: "12".repeat(32),
  client: "34".repeat(32),
  operationId: "56".repeat(32),
  expectedGeneration: 1,
  effect: { kind: "reauthorize", permissionsV2: { signKinds: [1], crypto: [] } },
};

test.skipIf(!available).each([
  {
    index: 4,
    value: { ...wrongB, v: 3 },
    reason: "verification",
    message: "invalid permission log",
  },
  {
    index: 5,
    value: { ...wrongB, v: 9 },
    reason: "update_required",
    message: "permission log update required",
  },
] as const)(
  "retains the saved head and rejects a signed $reason failure in the browser and kit",
  async ({ index, value, reason, message }) => {
    const first = await owner(server, index);
    const file = await createKit(server, first);
    const attempt = await beginRecovery(server, file.file);
    try {
      await attempt.browser.activate();
      const api = server.signed(first.key);
      const { signer_key: signerKey } = await devices(api);
      const options = {
        api,
        signerKey,
        wasm: attempt.wasm,
        key: first.key,
        accountId: first.account,
        anchor: first.anchor,
        db: first.db,
      };
      const log = openPermissionLog(options);
      await publishMembership(options);
      const before = await current(log);
      expect(await appendRaw(server, first, first.account, before, value, wrongB)).toMatchObject({
        result: "appended",
      });
      await expect(log.catchUp()).resolves.toEqual({ result: "unavailable", reason });
      await expect(log.rotateEpoch(100)).resolves.toEqual({ result: "unavailable", reason });
      const store = new LogStore({
        ...options,
        origin: api.origin,
        deviceKey: first.key.publicKey,
      });
      expect((await store.read())?.head).toEqual(before.head);
      await expect(
        RecoveryKit.open(attempt.wasm, attempt.kitDb, api.origin, file.file, server.forward),
      ).rejects.toThrow(message);
      await expect(attempt.kit.handoff()).rejects.toThrow(message);
      expect(device(await devices(api), file.key)?.state).toBe("active");
    } finally {
      attempt.browser.free();
      attempt.kit.free();
      attempt.web.close();
      attempt.kitDb.close();
      file.file.fill(0);
      dispose(first);
    }
  },
  30_000,
);

function switchedProtocol(): typeof fetch {
  let version: 1 | 2 = 1;
  return (input, init) => {
    const path = new URL(requestUrl(input)).pathname;
    if (path === "/v1/server") {
      return Promise.resolve(
        Response.json({ ...serverInfo(version), server_time: Math.floor(Date.now() / 1000) }),
      );
    }
    if (path.startsWith("/v1/sync/records/after/")) {
      version = 2;
      return Promise.resolve(Response.json({ error: { code: "unauthorized" } }, { status: 401 }));
    }
    return server.forward(input, init);
  };
}

function failLogRead(fail: () => Promise<Response>): typeof fetch {
  return (input, init) =>
    new URL(requestUrl(input)).pathname.startsWith("/v1/sync/records/after/")
      ? fail()
      : server.forward(input, init);
}

test.skipIf(!available)(
  "keeps HTTP unavailability distinct from network failure when opening a kit with a diagnostic head",
  async () => {
    const first = await owner(server, 10);
    const file = await createKit(server, first);
    const db = emptyDb();
    try {
      const wasm = await wasmOf();
      const basis = { accountId: first.account, head: (await current(first.log)).head };
      const open = async (fail: () => Promise<Response>) => {
        const kit = await RecoveryKit.open(
          wasm,
          db,
          server.publicOrigin,
          file.file,
          failLogRead(fail),
          basis,
        );
        kit.free();
      };
      const results = await Promise.allSettled([
        open(() =>
          Promise.resolve(Response.json({ error: { code: "unavailable" } }, { status: 503 })),
        ),
        open(() => Promise.reject(new TypeError("network fixture"))),
      ]);
      expect(results).toMatchObject([
        { status: "rejected", reason: { code: "unavailable", status: 503 } },
        { status: "rejected", reason: { code: "network" } },
      ]);
    } finally {
      db.close();
      file.file.fill(0);
      dispose(first);
    }
  },
  30_000,
);

test.skipIf(!available)(
  "keeps the confirmed protocol mismatch on both paths that check a diagnostic head",
  async () => {
    const first = await owner(server, 7);
    const file = await createKit(server, first);
    const db = emptyDb();
    try {
      const wasm = await wasmOf();
      const { publicOrigin } = server;
      const basis = { accountId: first.account, head: (await current(first.log)).head };
      const api = server.signed(first.key, switchedProtocol());
      const results = await Promise.allSettled([
        verifyLogBasis(
          {
            wasm,
            api,
            key: first.key,
            accountId: first.account,
            anchor: first.anchor,
          },
          basis,
        ),
        RecoveryKit.open(wasm, db, publicOrigin, file.file, switchedProtocol(), basis).then(
          (kit) => {
            kit.free();
            return true;
          },
        ),
      ]);
      expect(results).toMatchObject([
        { status: "rejected", reason: { code: "protocol_mismatch" } },
        { status: "rejected", reason: { code: "protocol_mismatch" } },
      ]);
    } finally {
      db.close();
      file.file.fill(0);
      dispose(first);
    }
  },
  30_000,
);

test.skipIf(!available)(
  "keeps the update reason when the chain extends the diagnostic head with an unknown format",
  async () => {
    const first = await owner(server, 8);
    const file = await createKit(server, first);
    const db = emptyDb();
    try {
      const wasm = await wasmOf();
      const { publicOrigin, forward } = server;
      const snapshot = await current(first.log);
      const basis = { accountId: first.account, head: snapshot.head };
      expect(
        await appendRaw(server, first, first.account, snapshot, { ...wrongB, v: 9 }, wrongB),
      ).toMatchObject({ result: "appended" });
      const rejected = { status: "rejected", reason: updateRequired };
      expect(
        await Promise.allSettled([
          verifyLogBasis(
            {
              wasm,
              api: server.signed(first.key),
              key: first.key,
              accountId: first.account,
              anchor: first.anchor,
            },
            basis,
          ),
          RecoveryKit.open(wasm, db, publicOrigin, file.file, forward, basis).then((kit) => {
            kit.free();
            return true;
          }),
        ]),
      ).toEqual([rejected, rejected]);
    } finally {
      db.close();
      file.file.fill(0);
      dispose(first);
    }
  },
  30_000,
);

test.skipIf(!available)(
  "refuses a writable capsule when the receiver already observed plaintext beyond its writer limit",
  async () => {
    const first = await owner(server, 6);
    const file = await createKit(server, first);
    const attempt = await beginRecovery(server, file.file);
    try {
      await attempt.browser.activate();
      const capsule = await attempt.kit.handoff();
      const scope = { origin: server.publicOrigin, accountId: first.account };
      await current(first.log);
      const row = await new LogStore({
        ...scope,
        deviceKey: first.key.publicKey,
        db: first.db,
      }).read();
      assert(row !== undefined);
      const store = new LogStore({ ...scope, deviceKey: attempt.id, db: attempt.web });
      // A device may have read a newer plaintext before it reached an epoch
      // for which it has no wrap. The watermark belongs to the verified chain.
      expect(
        await store.save(undefined, {
          ...row,
          state: undefined,
          wrap: undefined,
          plaintextVersion: 3,
        }),
      ).toBe(true);
      await expect(attempt.browser.stage(capsule)).rejects.toBe(updateRequired);
      expect(await store.readRecovery()).toBeUndefined();
      expect(device(await devices(server.signed(first.key)), file.key)?.state).toBe("active");
    } finally {
      attempt.browser.free();
      attempt.kit.free();
      attempt.web.close();
      attempt.kitDb.close();
      file.file.fill(0);
      dispose(first);
    }
  },
  30_000,
);

test.skipIf(!available)(
  "requires the transferred hash and checks B before staging and self-revocation",
  async () => {
    const first = await owner(server, 9);
    const file = await createKit(server, first);
    const attempt = await beginRecovery(server, file.file);
    try {
      const api = server.signed(first.key);
      const { kit, browser, wasm, kitDb, web, id } = attempt;
      const head = (await current(first.log)).head;
      const open = (hash: string) =>
        RecoveryKit.open(wasm, kitDb, api.origin, file.file, server.forward, {
          accountId: first.account,
          head: { seq: head.seq, hash },
        });
      await expect(open("00".repeat(32))).rejects.toBe(unverifiedLogBasis);
      (await open(head.hash)).free();
      await browser.activate();
      const capsule = await kit.handoff();
      const invalid = {
        ...capsule,
        pending: [
          {
            seq: capsule.head.seq,
            id: wrongB.operationId,
            content: encodeLogRecord(wrongB, 3),
          },
        ],
      };
      await expect(browser.stage(invalid)).rejects.toThrow("invalid permission log");
      const store = new LogStore({
        origin: api.origin,
        accountId: first.account,
        deviceKey: id,
        db: web,
      });
      expect(await store.readRecovery()).toBeUndefined();
      expect(device(await devices(api), file.key)?.state).toBe("active");
      await browser.stage(capsule);
      await kit.retire(capsule.head);
      expect(device(await devices(api), file.key)?.state).toBe("revoked");
      await expect(browser.complete()).resolves.toBe(true);
    } finally {
      attempt.browser.free();
      attempt.kit.free();
      attempt.web.close();
      attempt.kitDb.close();
      file.file.fill(0);
      dispose(first);
    }
  },
  30_000,
);

interface FileShape {
  account_id: string;
  kit_generation: number;
  pairs: {
    user?: { share: string };
    signer?: { share: string };
  };
}

function edit(file: Uint8Array, mutate: (input: FileShape) => void): Uint8Array {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a real file created by KitEnrollment
  const value = JSON.parse(new TextDecoder().decode(file)) as FileShape;
  mutate(value);
  return new TextEncoder().encode(JSON.stringify(value));
}

function swapPurpose(data: FileShape) {
  if (!data.pairs.user || !data.pairs.signer) throw new Error("fixture is missing a share");
  data.pairs.user.share = data.pairs.signer.share;
}

test.skipIf(!available)(
  "matches the recorded generation and rejects missing A/B, a different account, and a share of the wrong purpose",
  async () => {
    const original = await owner(server, 0);
    const different = await owner(server, 1);
    const kit = await createKit(server, original);
    const { publicOrigin, forward } = server;
    const wasm = await wasmOf();
    const db = emptyDb();
    const open = (file: Uint8Array) => RecoveryKit.open(wasm, db, publicOrigin, file, forward);
    try {
      const cases: { change: (data: FileShape) => void; code: string }[] = [
        {
          change(data) {
            data.kit_generation += 1;
          },
          code: "forbidden",
        },
        {
          change(data) {
            delete data.pairs.signer;
          },
          code: "invalid_request",
        },
        {
          change(data) {
            delete data.pairs.user;
          },
          code: "invalid_request",
        },
        {
          change(data) {
            data.account_id = different.account;
          },
          code: "forbidden",
        },
        { change: swapPurpose, code: "invalid_request" },
      ];
      await Promise.all(
        cases.map(({ change, code }) =>
          expect(open(edit(kit.file, change))).rejects.toMatchObject({ code }),
        ),
      );
    } finally {
      db.close();
      kit.file.fill(0);
      dispose(original, different);
    }
  },
  30_000,
);

test.skipIf(!available)(
  "accepts an older active kit, rejects an expired grace period and forbids the self-revoked file",
  async () => {
    const original = await owner(server, 2);
    const first = await createKit(server, original);
    const second = await createKit(server, original);
    const third = await createKit(server, original);
    const { publicOrigin, forward } = server;
    const api = server.signed(original.key);
    const wasm = await wasmOf();
    const db = emptyDb();
    try {
      server.expireKit(second.key, api.now() - 1);
      await expect(
        RecoveryKit.open(wasm, db, publicOrigin, second.file, forward),
      ).rejects.toMatchObject({ code: "forbidden" });
      const { api: kitApi, source } = await recoverySource(wasm, publicOrigin, first.file, forward);
      try {
        await cancelRevocation(kitApi, first.key);
      } finally {
        source.key.free();
      }
      const roster = await devices(api);
      expect(roster.current_kit_generation).toBe(third.generation);
      expect(device(roster, first.key)?.state).toBe("active");
      const recovered = await recover(server, first.file);
      try {
        expect(recovered.completed).toBe(true);
        expect(device(await devices(api), first.key)?.state).toBe("revoked");
        await expect(
          RecoveryKit.open(wasm, db, publicOrigin, first.file, forward),
        ).rejects.toMatchObject({ code: "forbidden" });
      } finally {
        recovered.browser.free();
        recovered.web.close();
      }
    } finally {
      db.close();
      for (const kit of [first, second, third]) kit.file.fill(0);
      dispose(original);
    }
  },
  30_000,
);

function corruptCheckpoint(seen: string[]): typeof fetch {
  return async (input, options) => {
    const path = new URL(requestUrl(input)).pathname;
    seen.push(path);
    const response = await server.forward(input, options);
    if (!path.startsWith("/v1/sync/records/after/")) return response;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- real response, altered for verification
    const page = (await response.json()) as SyncRecords;
    for (const entry of page.records) {
      if (entry.kind === "checkpoint") entry.checkpoint.wrap_count = 145;
    }
    return Response.json(page);
  };
}

test.skipIf(!available)(
  "checks checkpoint counts before fetching any pieces and allows only the configured kit CORS origin",
  async () => {
    const original = await owner(server, 3);
    const kit = await createKit(server, original);
    const wasm = await wasmOf();
    const db = emptyDb();
    const { publicOrigin, forward } = server;
    const preflight = (origin: string) =>
      forward(publicOrigin + "/v1/devices", {
        method: "OPTIONS",
        headers: {
          origin,
          "access-control-request-method": "GET",
          "access-control-request-headers": "authorization",
        },
      });
    try {
      expect((await preflight(allowedOrigin)).headers.get("access-control-allow-origin")).toBe(
        allowedOrigin,
      );
      expect(
        (await preflight(allowedOrigin + ".other")).headers.get("access-control-allow-origin"),
      ).toBeNull();
      const originFetch: typeof fetch = async (input, options) => {
        const headers = new Headers(options?.headers);
        headers.set("Origin", allowedOrigin);
        const response = await forward(input, { ...options, headers });
        expect(response.headers.get("access-control-allow-origin")).toBe(allowedOrigin);
        return response;
      };
      (await RecoveryKit.open(wasm, db, publicOrigin, kit.file, originFetch)).free();
      const seen: string[] = [];
      await expect(
        RecoveryKit.open(wasm, db, publicOrigin, kit.file, corruptCheckpoint(seen)),
      ).rejects.toThrow(/checkpoint|wrap/iu);
      expect(seen.some((path) => path.includes("/records/after/"))).toBe(true);
      expect(seen.some((path) => path.includes("/checkpoints/"))).toBe(false);
      await revokeDevice(server.signed(original.key), kit.key);
    } finally {
      db.close();
      kit.file.fill(0);
      dispose(original);
    }
  },
  30_000,
);

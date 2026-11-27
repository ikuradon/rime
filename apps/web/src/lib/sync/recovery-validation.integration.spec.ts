import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { cancelRevocation, devices, recoverySource, revokeDevice } from "../account/index.ts";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "../account/integration-support.ts";
import { RecoveryKit } from "../account/recovery-kit.ts";
import { dispose, owner } from "./integration-support.ts";
import { createKit, device, emptyDb, recover, wasmOf } from "./recovery.integration-support.ts";
import type { SyncRecords } from "@rime/api-types";

const allowedOrigin = "https://kit.rime.example";
let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(4, allowedOrigin);
}, 15_000);
afterAll(async () => {
  if (available) await server?.close();
});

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

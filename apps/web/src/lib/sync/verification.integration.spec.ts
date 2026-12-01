// oxlint-disable eslint/max-lines -- A single fixture covers checkpoint corruption and interrupted catch-up.
import { wasmForSync } from "./signed-record-support.ts";
import { createHash } from "node:crypto";
import { afterAll, assert, beforeAll, expect, test } from "vite-plus/test";
import {
  MAX_EPOCH_PARTS,
  type EpochPart,
  type SyncKeyWrap,
  type SyncKeyWraps,
  type SyncRecords,
} from "@rime/api-types";
import {
  available,
  launchDeviceServer,
  requestUrl,
  type DeviceServer,
} from "../account/integration-support.ts";
import { freshFactory, seedDevice, seedAccount, tab } from "../storage/test-support.ts";
import {
  append,
  current,
  decision,
  dispose,
  owner,
  rotate,
  rotationVersion,
} from "./integration-support.ts";
import { LogStore } from "./store.ts";

let server: DeviceServer;
beforeAll(async () => {
  if (available) server = await launchDeviceServer(3);
}, 15000);
afterAll(async () => {
  if (available) await server?.close();
});

type Mode =
  | "signature"
  | "chain"
  | "ciphertext"
  | "part"
  | "missing-part"
  | "missing-wrap"
  | "wrap"
  | "matching-server-root"
  | "part-count"
  | "zero-parts"
  | "wrap-count";

function change(value: string): string {
  return (value[0] === "A" ? "B" : "A") + value.slice(1);
}

function responseForPage(
  page: SyncRecords,
  mode: Mode,
  wraps: SyncKeyWrap[] | undefined,
): Response {
  for (const entry of page.records) {
    if (entry.kind === "checkpoint") {
      if (mode === "part-count") entry.checkpoint.part_count = MAX_EPOCH_PARTS + 1;
      if (mode === "zero-parts") entry.checkpoint.part_count = 0;
      if (mode === "wrap-count") entry.checkpoint.wrap_count = 145;
      if (wraps !== undefined) {
        entry.checkpoint.wrap_count = wraps.length;
        entry.checkpoint.wraps_root = rootForWraps(wraps);
      }
    } else {
      const record = entry.record;
      if (mode === "ciphertext") record.ciphertext = change(record.ciphertext);
      if (mode === "signature") record.header.sig = "0".repeat(128);
      if (mode === "chain") record.header.prev_hash = "0".repeat(64);
    }
  }
  return Response.json(page);
}

const tamper =
  (mode: Mode, requested: string[], changed?: SyncKeyWrap[]): typeof fetch =>
  async (input, options) => {
    const path = new URL(requestUrl(input)).pathname;
    requested.push(path);
    const response = await server.forward(input, options);
    if (!response.ok) return response;
    if (path.includes("/records/after/")) {
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- forwarded JSON from the integration server
      const page: SyncRecords = await response.json();
      return responseForPage(page, mode, changed);
    }
    if (mode === "part" && path.endsWith("/parts/0")) {
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- forwarded JSON from the integration server
      const part: EpochPart = await response.json();
      return Response.json({ ...part, data: change(part.data) });
    }
    if (mode === "missing-part" && path.endsWith("/parts/0"))
      return Response.json({ error: { code: "not_found" } }, { status: 404 });
    if (mode === "missing-wrap" && path.endsWith("/wraps")) return Response.json({ wraps: [] });
    if ((mode === "wrap" || mode === "matching-server-root") && path.endsWith("/wraps")) {
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- forwarded JSON from the integration server
      const { wraps }: SyncKeyWraps = await response.json();
      return Response.json({ wraps: changed ?? alterWraps(wraps) });
    }
    return response;
  };

function alterWraps(wraps: SyncKeyWrap[]): SyncKeyWrap[] {
  return wraps.map((wrap) => ({ ...wrap, sealed: change(wrap.sealed) }));
}

test.skipIf(!available)(
  "rejects altered signatures, chains, ciphertext, checkpoint pieces and oversized counts before applying state",
  async () => {
    const d1 = await owner(server, 0);
    try {
      const epoch = await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
      const written = await append(d1.log, decision(d1.key.publicKey, "authentic"));
      const api = server.signed(d1.key);
      const { wraps } = await api.request<SyncKeyWraps>(
        "GET",
        `/v1/sync/checkpoints/${epoch.seq}/wraps`,
      );
      const changed = alterWraps(wraps);
      // Sanity check this test's independently calculated root against the genuine server response.
      const { records } = await api.request<SyncRecords>("GET", "/v1/sync/records/after/0");
      expect(records[0]).toMatchObject({ checkpoint: { wraps_root: rootForWraps(wraps) } });

      await rejectTampered(d1, written.seq, changed);
      const cleanStorage = tab(freshFactory());
      await seedDevice(cleanStorage, d1.key.publicKey, d1.key.export());
      await seedAccount(cleanStorage, d1.key.publicKey, d1.account);
      expect((await current(d1.reopen(undefined, cleanStorage), written.seq)).head.seq).toBe(
        written.seq,
      );
      cleanStorage.close();
      expect(await d1.log.catchUp(written.seq + 1)).toEqual({
        result: "unavailable",
        reason: "verification",
      });
    } finally {
      dispose(d1);
    }
  },
  30000,
);

test.skipIf(!available)(
  "rejects a real extra wrap for another recipient even with a matching server root and count",
  async () => {
    const d1 = await owner(server, 1);
    const storage = tab(freshFactory());
    await seedDevice(storage, d1.key.publicKey, d1.key.export());
    await seedAccount(storage, d1.key.publicKey, d1.account);
    try {
      const head = await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
      const api = server.signed(d1.key);
      const { wraps } = await api.request<SyncKeyWraps>(
        "GET",
        `/v1/sync/checkpoints/${head.seq}/wraps`,
      );
      assert(wraps[0] !== undefined);
      const extra = await extraWrap(d1, wraps[0]);
      const log = d1.reopen(tamper("matching-server-root", [], [...wraps, extra]), storage);
      expect(await log.catchUp()).toEqual({ result: "unavailable", reason: "verification" });
      const store = new LogStore({
        db: storage,
        origin: api.origin,
        accountId: d1.account,
        deviceKey: d1.key.publicKey,
      });
      expect(await store.read()).toBeUndefined();
      expect((await current(d1.reopen(undefined, storage))).head).toEqual(head);
    } finally {
      storage.close();
      dispose(d1);
    }
  },
  30000,
);

async function extraWrap(
  d1: Awaited<ReturnType<typeof owner>>,
  authorWrap: SyncKeyWrap,
): Promise<SyncKeyWrap> {
  const wasm = await wasmForSync();
  const stranger = server.wasm.DeviceKey.generate();
  const keys = wasm.openWrap(d1.key, d1.account, authorWrap);
  try {
    return wasm.wrapKeys(d1.key, stranger.publicKey, keys);
  } finally {
    keys.free();
    stranger.free();
  }
}

async function rejectTampered(
  d1: Awaited<ReturnType<typeof owner>>,
  minimum: number,
  changed: SyncKeyWrap[],
): Promise<void> {
  const api = server.signed(d1.key);
  const modes: Mode[] = [
    "signature",
    "chain",
    "ciphertext",
    "part",
    "missing-part",
    "missing-wrap",
    "wrap",
    "matching-server-root",
    "part-count",
    "zero-parts",
    "wrap-count",
  ];
  const trials = modes.map((mode) => ({
    mode,
    requested: [] as string[],
    storage: tab(freshFactory()),
  }));
  await Promise.all(
    trials.map(async ({ mode, requested, storage }) => {
      await seedDevice(storage, d1.key.publicKey, d1.key.export());
      await seedAccount(storage, d1.key.publicKey, d1.account);
      const log = d1.reopen(
        tamper(mode, requested, mode === "matching-server-root" ? changed : undefined),
        storage,
      );
      expect(await log.catchUp(minimum)).toEqual({
        result: "unavailable",
        reason: "verification",
      });
      const row = new LogStore({
        db: storage,
        origin: api.origin,
        accountId: d1.account,
        deviceKey: d1.key.publicKey,
      });
      expect(await row.read()).toBeUndefined();
      storage.close();
    }),
  );
  expect(trials.slice(-3).map(({ requested }) => requested)).toEqual(
    Array.from({ length: 3 }, () => ["/v1/sync/records/after/0"]),
  );
}

test.skipIf(!available)(
  "keeps the saved head, blocks writes on stale and interrupted reads, and resumes the same chain",
  // oxlint-disable-next-line eslint/max-lines-per-function -- The same client and storage survive all fault stages.
  async () => {
    const d1 = await owner(server, 2);
    const api = server.signed(d1.key);
    const scope = { origin: api.origin, accountId: d1.account, deviceKey: d1.key.publicKey };
    const store = new LogStore({ ...scope, db: d1.db });
    try {
      await rotate(d1.log, await rotationVersion(d1.log, d1.key.publicKey));
      const before = await current(d1.log);
      const copy = tab(freshFactory());
      try {
        await seedDevice(copy, d1.key.publicKey, d1.key.export());
        await seedAccount(copy, d1.key.publicKey, d1.account);
        const changeLog = d1.reopen(undefined, copy);
        let fault: "stale" | "offline" | "restored" = "restored";
        const written: string[] = [];
        // oxlint-disable vitest/no-conditional-in-test -- The wire fixture switches faults without reopening the client.
        const log = d1.reopen((input, options) => {
          const path = new URL(requestUrl(input)).pathname;
          if (options?.method === "POST") written.push(path);
          if (fault === "offline") return Promise.reject(new TypeError("offline fixture"));
          if (fault === "stale" && path.includes("/records/after/"))
            return Promise.resolve(
              Response.json({ head: { seq: 0, hash: before.head.hash }, records: [] }),
            );
          return server.forward(input, options);
        });
        // oxlint-enable vitest/no-conditional-in-test
        // Use a current snapshot from this client's own log for the write guards.
        const fresh = await current(log);
        fault = "stale";
        await expect(log.catchUp()).resolves.toEqual({
          result: "unavailable",
          reason: "verification",
        });
        await expect(
          log.appendDecision(fresh, decision(d1.key.publicKey, "stale")),
        ).resolves.toEqual({ result: "unavailable", reason: "verification" });
        expect(log.diagnostic?.()).toMatchObject({
          origin: scope.origin,
          accountId: scope.accountId,
          verifiedHead: fresh.head,
          reason: "verification",
        });
        fault = "offline";
        await expect(log.rotateEpoch(100)).resolves.toEqual({
          result: "unavailable",
          reason: "transport",
        });
        expect((await store.read())?.head).toEqual(fresh.head);
        expect(written).toEqual([]);
        const next = await append(changeLog, decision(d1.key.publicKey, "next"));
        fault = "restored";
        expect((await current(log)).head.seq).toBe(next.seq);
        expect(log.diagnostic?.()).toBeUndefined();
        expect(await append(log, decision(d1.key.publicKey, "resumed"))).toMatchObject({
          seq: next.seq + 1,
        });
      } finally {
        copy.close();
      }
    } finally {
      dispose(d1);
    }
  },
  30_000,
);

function rootForWraps(wraps: SyncKeyWrap[]): string {
  const items = wraps
    .toSorted((a, b) => a.recipient_key.localeCompare(b.recipient_key))
    .map((wrap) => {
      const epoch = Buffer.alloc(8);
      epoch.writeBigUInt64BE(BigInt(wrap.epoch));
      return tagged("rime/sync/v1/epoch-wrap", [
        epoch,
        Buffer.from(wrap.recipient_key, "hex"),
        Buffer.from(wrap.sender_key, "hex"),
        createHash("sha256").update(wrap.sealed).digest(),
      ]);
    });
  return tagged("rime/sync/v1/epoch-wraps", [u32(items.length), Buffer.concat(items)]).toString(
    "hex",
  );
}

function tagged(domain: string, parts: Buffer[]): Buffer {
  const tag = createHash("sha256").update(domain).digest();
  const hash = createHash("sha256").update(tag).update(tag);
  for (const part of parts) hash.update(u32(part.length)).update(part);
  return hash.digest();
}

function u32(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

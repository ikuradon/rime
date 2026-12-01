import { readFileSync } from "node:fs";
import { assert, expect, test } from "vite-plus/test";
import type { EpochPart, SyncKeyWrap, SyncRecords } from "@rime/api-types";
import { ApiClient } from "../api/index.ts";
import { freshFactory, seedDevice, seedAccount, tab } from "../storage/test-support.ts";
import { present } from "../storage/wasm-support.ts";
import { openPermissionLog } from "./index.ts";
import { initSyncWasm } from "./signed-record-support.ts";
import { LogStore } from "./store.ts";
import type { Checkpoint } from "./wasm.ts";

interface Published {
  page: SyncRecords;
  parts: EpochPart[];
  wraps: SyncKeyWrap[];
}

interface Vector {
  deviceKey: string;
  accountId: string;
  anchor: string;
  initialSecret: string;
  client: string;
  initial: Published;
  valid: Published;
  badRoot: Published;
  badMembers: Published;
}

const path = new URL(
  "../../../../../crates/rime-core/src/tests/sync-open-vector.json",
  import.meta.url,
);
// oxlint-disable-next-line typescript/no-unsafe-assignment -- fixed vector generated and checked by the native Rust test
const vector: Vector = JSON.parse(readFileSync(path, "utf8"));

function checkpoint(published: Published): Checkpoint {
  const entry = published.page.records[0];
  assert(entry?.kind === "checkpoint");
  return {
    header: entry.header,
    info: entry.checkpoint,
    parts: published.parts,
    wraps: published.wraps,
  };
}

/** Replay a single fixed checkpoint as the server's read API would. */
function replay(published: Published): typeof fetch {
  const seq = published.page.head.seq;
  const replies = new Map<string, unknown>([
    [`/v1/sync/records/after/${seq - 1}`, published.page],
    [`/v1/sync/checkpoints/${seq}/parts/0`, published.parts[0]],
    [`/v1/sync/checkpoints/${seq}/wraps`, { wraps: published.wraps }],
  ]);
  return (input) => {
    assert(typeof input === "string");
    const body = replies.get(new URL(input).pathname);
    assert(body !== undefined);
    return Promise.resolve(Response.json(body));
  };
}

type Wasm = Awaited<ReturnType<typeof initSyncWasm>>;

function expectPrivateMismatch(
  wasm: Wasm,
  key: ReturnType<Wasm["DeviceKey"]["open"]>,
  anchor: Uint8Array,
  published: Published,
): void {
  const reader = wasm.TrustAnchor.fromBytes(anchor);
  const corrupt = checkpoint(published);
  try {
    const publicHead = reader.follow(corrupt);
    try {
      expect(publicHead.head).toEqual(published.page.head);
    } finally {
      publicHead.free();
    }
    expect(() => reader.open(key, corrupt)).toThrow(
      "permission log: the author's members differ from the fetched wraps",
    );
  } finally {
    reader.free();
  }
}

const corruptions = ["badRoot", "badMembers"] as const;

test.skipIf(!present).each(corruptions)(
  "real WASM rejects encrypted checkpoint %s after verifying its public root and signature",
  async (name) => {
    const wasm = await initSyncWasm();
    const key = wasm.DeviceKey.open(Buffer.from(vector.deviceKey, "hex"));
    const db = tab(freshFactory());
    const origin = "https://checkpoint-vector.example";
    const accountId = vector.accountId;
    const anchor = Buffer.from(vector.anchor, "hex");
    await seedDevice(db, key.publicKey, key.export());
    await seedAccount(db, key.publicKey, accountId);
    const log = (published: Published) =>
      openPermissionLog({
        wasm,
        db,
        key,
        accountId,
        anchor,
        api: new ApiClient(origin, 1, key, replay(published)),
      });
    const storage = new LogStore({ db, deviceKey: key.publicKey, accountId, origin });
    try {
      const initial = await log(vector.initial).catchUp();
      assert(initial.result === "current");
      expect(initial.snapshot.clients.get(vector.client)?.connected).toBe(true);
      expect(initial.snapshot.secrets.has(vector.initialSecret)).toBe(true);
      const before = await storage.read();
      expect(before?.head).toEqual(vector.initial.page.head);

      expectPrivateMismatch(wasm, key, initial.snapshot.anchor, vector[name]);
      expect(await log(vector[name]).catchUp()).toEqual({
        result: "unavailable",
        reason: "verification",
      });
      expect(await storage.read()).toEqual(before);

      const valid = await log(vector.valid).catchUp();
      assert(valid.result === "current");
      expect(valid.snapshot.head).toEqual(vector.valid.page.head);
      expect(valid.snapshot.clients.size).toBe(0);
      expect(valid.snapshot.secrets.size).toBe(0);
    } finally {
      db.close();
      key.free();
    }
  },
);

import { describe, expect, it } from "vite-plus/test";

import { SchemaOutdatedError } from "./schema-errors.ts";
import { loadCurrentDeviceKey } from "./device-keys.ts";
import { loadEnrollment } from "./enrollments.ts";
import { SCHEMA_VERSION, STORES } from "./schema.ts";
import { listOps } from "./ops.ts";
import { readShare } from "./share-store.ts";
import {
  bytes,
  freshFactory,
  hex,
  openIgnoringVersionChange,
  rawDb,
  rawGet,
  rawPut,
  tab,
} from "./test-support.ts";

const sealed = {
  v: 5,
  enrollmentId: hex(3),
  createdAt: 1,
  forServer: bytes(4),
  envelope: bytes(5),
};
const legacy = {
  enrollmentId: hex(3),
  createdAt: 1,
  forServer: bytes(4),
  envelope: bytes(5),
  forNewDevice: bytes(6),
};

function seedShare(db: ReturnType<typeof tab>, value: Uint8Array): Promise<void> {
  return rawPut(db, STORES.shares, hex(1), { bytes: value, pairId: hex(1), writtenAt: 1 });
}

async function seedKey(db: ReturnType<typeof tab>, value: Uint8Array): Promise<void> {
  await rawPut(db, STORES.deviceKeys, hex(2), { bytes: value, publicKey: hex(2), createdAt: 1 });
  await rawPut(db, STORES.meta, "current_device_key", hex(2));
}

function seedOp(
  db: ReturnType<typeof tab>,
  opId: string,
  value: { kind: string; detail: Uint8Array },
): Promise<void> {
  return rawPut(db, STORES.ops, opId, { ...value, opId, createdAt: 1 });
}

describe("schema", () => {
  it("creates every store on first open", async () => {
    const db = await rawDb(tab(freshFactory()));
    expect([...db.objectStoreNames].toSorted()).toEqual(Object.values(STORES).toSorted());
  });

  it("keeps shares, device keys and enrollments across a later schema version", async () => {
    const factory = freshFactory();
    const v1 = tab(factory);
    await seedShare(v1, bytes(1, 2));
    await seedKey(v1, bytes(3));
    await rawPut(v1, STORES.enrollments, hex(3), sealed);
    v1.close();
    const next = tab(factory, SCHEMA_VERSION + 1);
    expect(await readShare(next, hex(1))).toEqual(bytes(1, 2));
    expect((await loadCurrentDeviceKey(next))?.bytes).toEqual(bytes(3));
    expect((await loadEnrollment(next, hex(3)))?.forServer).toEqual(bytes(4));
  });

  it("does not block another tab's upgrade: an open connection lets go", async () => {
    const factory = freshFactory();
    const old = tab(factory);
    await seedShare(old, bytes(1));
    const upgraded = await rawDb(tab(factory, SCHEMA_VERSION + 1));
    expect(upgraded.version).toBe(SCHEMA_VERSION + 1);
  });
});

describe("schema upgrades across old and new code", () => {
  it("tells old code that the data is newer, instead of failing obscurely", async () => {
    const factory = freshFactory();
    await rawDb(tab(factory, SCHEMA_VERSION + 1));
    await expect(rawDb(tab(factory))).rejects.toBeInstanceOf(SchemaOutdatedError);
  });

  it("reports a blocked upgrade while another connection stays open", async () => {
    const factory = freshFactory();
    // A connection that ignores `versionchange` (an old bundle).
    const stubborn = await openIgnoringVersionChange(factory, SCHEMA_VERSION);
    let blocked = 0;
    const next = tab(factory, SCHEMA_VERSION + 1, {
      onBlocked: () => {
        blocked += 1;
        stubborn.close();
      },
    });
    const db = await rawDb(next);
    expect(blocked).toBe(1);
    expect(db.version).toBe(SCHEMA_VERSION + 1);
  });
});

const encodeDraft = (message: object) => new TextEncoder().encode(JSON.stringify(message));
it("scrubs only private draft request bodies from v1 operation storage", async () => {
  const factory = freshFactory();
  const old = tab(factory, 1);
  const prefix = `https://rime.example ${hex(1)} POST`;
  const target = `${prefix} /v1/enrollments/${hex(2)}/messages`;
  await seedOp(old, hex(3), {
    kind: target,
    detail: encodeDraft({ step: "import_shares", for_server: "marker" }),
  });
  await seedOp(old, hex(4), {
    kind: target,
    detail: encodeDraft({ step: "dkg_round2", device_package: "marker" }),
  });
  await seedOp(old, hex(5), {
    kind: `${prefix} /v1/accounts`,
    detail: encodeDraft({ invite_code: "marker" }),
  });
  await seedOp(old, hex(6), {
    kind: target,
    detail: encodeDraft({ step: "storage_challenge", op_id: hex(6) }),
  });
  await seedOp(old, hex(7), { kind: "other", detail: bytes(7) });
  old.close();
  const next = tab(factory);
  expect((await listOps(next)).map((op) => op.opId).toSorted()).toEqual([hex(6), hex(7)]);
});

it("adds the permission log in v2→v3 and preserves the existing stores and data", async () => {
  const factory = freshFactory();
  const old = tab(factory, 2);
  const v2 = await rawDb(old);
  const names = [...v2.objectStoreNames].toSorted();
  expect(names).not.toContain(STORES.permissionLog);
  await seedShare(old, bytes(1, 2));
  await seedKey(old, bytes(3));
  await rawPut(old, STORES.enrollments, hex(3), legacy);
  old.close();

  const upgraded = tab(factory, 3);
  try {
    const v3 = await rawDb(upgraded);
    expect([...v3.objectStoreNames].toSorted()).toEqual(
      [...names, STORES.permissionLog].toSorted(),
    );
    expect(await readShare(upgraded, hex(1))).toEqual(bytes(1, 2));
    expect((await loadCurrentDeviceKey(upgraded))?.bytes).toEqual(bytes(3));
    expect(await rawGet(upgraded, STORES.enrollments, hex(3))).toEqual(legacy);
  } finally {
    upgraded.close();
  }
});

it("preserves v3 secrets and permission log when adding the two v4 stores", async () => {
  const factory = freshFactory();
  const old = tab(factory, 3);
  const current = tab(factory, 4);
  const logKey = ["https://rime.example", hex(1), hex(2), "log"];
  const log = { head: { seq: 3, hash: hex(4) }, anchor: bytes(5, 6) };
  try {
    await seedShare(old, bytes(1, 2));
    await seedKey(old, bytes(3, 4));
    await rawPut(old, STORES.permissionLog, logKey, log);
    const db = await rawDb(current);
    expect(db.version).toBe(4);
    expect([...db.objectStoreNames].toSorted()).toEqual(Object.values(STORES).toSorted());
    const inbox = db.transaction(STORES.approvalMailbox).objectStore(STORES.approvalMailbox);
    expect(inbox.index("expires").keyPath).toBe("expiresAt");
    expect(await readShare(current, hex(1))).toEqual(bytes(1, 2));
    expect((await loadCurrentDeviceKey(current))?.bytes).toEqual(bytes(3, 4));
    expect(await rawGet(current, STORES.permissionLog, logKey)).toEqual(log);
  } finally {
    old.close();
    current.close();
  }
});

function cloneKey(key: string | readonly string[]): string | string[] {
  return typeof key === "string" ? key : [...key];
}

it("upgrades v4 without rewriting saved account data or opening a registration", async () => {
  const factory = freshFactory();
  const old = tab(factory, 4);
  const current = tab(factory, 5);
  const origin = "https://rime.example";
  const key = hex(2);
  const account = hex(3);
  const rows = [
    [STORES.deviceAccounts, key, { publicKey: key, accountId: account, boundAt: 1 }],
    [STORES.meta, `pairing:${origin}:${key}`, { accountId: account, anchor: bytes(6) }],
    [STORES.meta, `replacement-kit:${origin}:${key}:${hex(4)}`, [{ enrollmentId: hex(7) }]],
    [STORES.meta, `recovery-browser:${origin}`, { deviceKey: key }],
    [STORES.permissionLog, [origin, account, key, "revoked"], true],
    [STORES.permissionLog, [origin, account, key, "recovery"], { head: { seq: 1, hash: hex(5) } }],
    [STORES.approvalMailbox, [account, hex(8)], { expiresAt: 100, requested: 1 }],
    [STORES.workerDiagnostics, "ring", [{ at: 1, event: "claim" }]],
  ] as const;
  await seedShare(old, bytes(1));
  await seedKey(old, bytes(2));
  await rawPut(old, STORES.enrollments, hex(3), legacy);
  await Promise.all(
    rows.map(([store, rowKey, value]) => rawPut(old, store, cloneKey(rowKey), value)),
  );
  const db = await rawDb(current);
  expect(db.version).toBe(5);
  expect(await readShare(current, hex(1))).toEqual(bytes(1));
  expect(await loadCurrentDeviceKey(current)).toEqual({ publicKey: key, bytes: bytes(2) });
  expect(await rawGet(current, STORES.enrollments, hex(3))).toEqual({
    v: 4,
    enrollmentId: hex(3),
    createdAt: 1,
    forServer: bytes(4),
    envelope: bytes(5),
  });
  await expect(loadEnrollment(current, hex(3))).rejects.toThrow(/malformed/u);
  expect(await rawGet(current, STORES.meta, "registration-owner")).toBeUndefined();
  const read = await Promise.all(
    rows.map(([store, rowKey]) => rawGet(current, store, cloneKey(rowKey))),
  );
  expect(read).toEqual(rows.map(([, , value]) => value));
  await expect(rawDb(tab(factory, 4))).rejects.toBeInstanceOf(SchemaOutdatedError);
  old.close();
  current.close();
});

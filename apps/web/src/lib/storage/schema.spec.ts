import { describe, expect, it } from "vite-plus/test";

import { Connection } from "./connection.ts";
import { commit, onSuccess, transact } from "./db.ts";
import { SchemaOutdatedError } from "./schema-errors.ts";
import { saveDeviceKey, loadCurrentDeviceKey } from "./device-keys.ts";
import { loadEnrollment, saveEnrollmentContribution } from "./enrollments.ts";
import { SCHEMA_VERSION, STORES } from "./schema.ts";
import { listOps, saveOp } from "./ops.ts";
import { readShare, writeShare } from "./share-store.ts";
import {
  bytes,
  freshFactory,
  hex,
  openIgnoringVersionChange,
  tab,
  testWriter,
} from "./test-support.ts";

describe("schema", () => {
  it("creates every store on first open", async () => {
    const db = await tab(freshFactory()).db();
    expect([...db.objectStoreNames].toSorted()).toEqual(Object.values(STORES).toSorted());
  });

  it("keeps shares, device keys and enrollments across a later schema version", async () => {
    const factory = freshFactory();
    const v1 = tab(factory);
    await writeShare(testWriter(v1), hex(1), bytes(1, 2));
    await saveDeviceKey(testWriter(v1), hex(2), bytes(3));
    await saveEnrollmentContribution(testWriter(v1), hex(3), {
      forServer: bytes(4),
      forNewDevice: bytes(5),
    });
    v1.close();
    const next = tab(factory, SCHEMA_VERSION + 1);
    expect(await readShare(next, hex(1))).toEqual(bytes(1, 2));
    expect((await loadCurrentDeviceKey(next))?.bytes).toEqual(bytes(3));
    expect((await loadEnrollment(next, hex(3)))?.forServer).toEqual(bytes(4));
  });

  it("does not block another tab's upgrade: an open connection lets go", async () => {
    const factory = freshFactory();
    const old = tab(factory);
    await writeShare(testWriter(old), hex(1), bytes(1));
    const upgraded = await tab(factory, SCHEMA_VERSION + 1).db();
    expect(upgraded.version).toBe(SCHEMA_VERSION + 1);
  });
});

describe("schema upgrades across old and new code", () => {
  it("tells old code that the data is newer, instead of failing obscurely", async () => {
    const factory = freshFactory();
    await tab(factory, SCHEMA_VERSION + 1).db();
    await expect(tab(factory).db()).rejects.toBeInstanceOf(SchemaOutdatedError);
  });

  it("reports a blocked upgrade while another connection stays open", async () => {
    const factory = freshFactory();
    // A connection that ignores `versionchange` (an old bundle).
    const stubborn = await openIgnoringVersionChange(factory, SCHEMA_VERSION);
    let blocked = 0;
    const next = new Connection({
      factory,
      version: SCHEMA_VERSION + 1,
      onBlocked: () => {
        blocked += 1;
        stubborn.close();
      },
    });
    const db = await next.db();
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
  await saveOp(testWriter(old), hex(3), {
    kind: target,
    detail: encodeDraft({ step: "import_shares", for_server: "marker" }),
  });
  await saveOp(testWriter(old), hex(4), {
    kind: target,
    detail: encodeDraft({ step: "dkg_round2", device_package: "marker" }),
  });
  await saveOp(testWriter(old), hex(5), {
    kind: `${prefix} /v1/accounts`,
    detail: encodeDraft({ invite_code: "marker" }),
  });
  await saveOp(testWriter(old), hex(6), {
    kind: target,
    detail: encodeDraft({ step: "storage_challenge", op_id: hex(6) }),
  });
  await saveOp(testWriter(old), hex(7), { kind: "other", detail: bytes(7) });
  old.close();
  const next = tab(factory);
  expect((await listOps(next)).map((op) => op.opId).toSorted()).toEqual([hex(6), hex(7)]);
});

it("adds the permission log in v2→v3 and preserves the existing stores and data", async () => {
  const factory = freshFactory();
  const old = tab(factory, 2);
  const v2 = await old.db();
  const names = [...v2.objectStoreNames].toSorted();
  expect(names).not.toContain(STORES.permissionLog);
  await writeShare(testWriter(old), hex(1), bytes(1, 2));
  await saveDeviceKey(testWriter(old), hex(2), bytes(3));
  await saveEnrollmentContribution(testWriter(old), hex(3), {
    forServer: bytes(4),
    forNewDevice: bytes(5),
  });
  old.close();

  const upgraded = tab(factory, 3);
  try {
    const v3 = await upgraded.db();
    expect([...v3.objectStoreNames].toSorted()).toEqual(
      [...names, STORES.permissionLog].toSorted(),
    );
    expect(await readShare(upgraded, hex(1))).toEqual(bytes(1, 2));
    expect((await loadCurrentDeviceKey(upgraded))?.bytes).toEqual(bytes(3));
    expect((await loadEnrollment(upgraded, hex(3)))?.forServer).toEqual(bytes(4));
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
    await writeShare(testWriter(old), hex(1), bytes(1, 2));
    await saveDeviceKey(testWriter(old), hex(2), bytes(3, 4));
    await commit(old, [STORES.permissionLog], (tx) => {
      tx.objectStore(STORES.permissionLog).put(log, logKey);
    });
    const db = await current.db();
    expect(db.version).toBe(4);
    expect([...db.objectStoreNames].toSorted()).toEqual(Object.values(STORES).toSorted());
    const inbox = db.transaction(STORES.approvalMailbox).objectStore(STORES.approvalMailbox);
    expect(inbox.index("expires").keyPath).toBe("expiresAt");
    expect(await readShare(current, hex(1))).toEqual(bytes(1, 2));
    expect((await loadCurrentDeviceKey(current))?.bytes).toEqual(bytes(3, 4));
    expect(
      await transact<unknown>(current, [STORES.permissionLog], "readonly", null, (tx, done) => {
        onSuccess<unknown>(tx.objectStore(STORES.permissionLog).get(logKey), done);
      }),
    ).toEqual(log);
  } finally {
    old.close();
    current.close();
  }
});

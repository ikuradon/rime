/* oxlint-disable eslint/no-await-in-loop, promise/always-return, vitest/require-to-throw-message -- 開始の順序を保つ試験 */
import { expect, test } from "vite-plus/test";
import { freshFactory, hex, tab } from "./test-support.ts";
import {
  beginTrial,
  closeTrial,
  PairingLease,
  type DbSource,
  type Writer,
  listStartRecords,
  loadSasBudget,
  loadTrial,
  loadUsedSids,
  PairingStartError,
  saveStartRecord,
  SAS_START_WINDOW_MS,
  updateStartRecord,
  type StartRecord,
} from "./index.ts";

const origin = "https://rime.example";
const key = hex(7);
const sid = (n: number) => n.toString(16).padStart(32, "0");
const sas = (now: number, n: number, role: "d1" | "d2" = "d2") => ({
  origin,
  role,
  mode: "sas" as const,
  deviceKey: key,
  now,
  sid: sid(n),
});

/** The owner writer of a fresh lease on `db`: what the one tab holding the Web Lock would have. */
async function owner(db: DbSource): Promise<Writer> {
  return (await PairingLease.acquire(db, origin)).owner();
}

async function rejection(promise: Promise<unknown>): Promise<PairingStartError> {
  const error: unknown = await promise.then(
    () => {},
    (cause: unknown) => cause,
  );
  expect(error).toBeInstanceOf(PairingStartError);
  if (!(error instanceof PairingStartError)) throw new TypeError("unreachable");
  return error;
}

test("generations advance in one transaction and never repeat", async () => {
  const db = tab(freshFactory());
  const o = await owner(db);
  const qr = await beginTrial(o, { origin, role: "d2", mode: "qr", deviceKey: key, now: 10 });
  expect(qr).toMatchObject({ generation: 1, mode: "qr", sid: null, open: true });
  const next = await beginTrial(o, sas(20, 1));
  expect(next).toMatchObject({ generation: 2, mode: "sas", sid: sid(1) });
  await closeTrial(o, origin, "d2", 2, "switch");
  expect(await loadTrial(db, origin, "d2")).toMatchObject({ generation: 2, open: false });
  // closing a stale generation leaves the newer one alone
  const third = await beginTrial(o, { origin, role: "d2", mode: "qr", deviceKey: key, now: 30 });
  await closeTrial(o, origin, "d2", 2, "late");
  expect(await loadTrial(db, origin, "d2")).toMatchObject({
    generation: third.generation,
    open: true,
  });
  db.close();
});

test("QR starts spend no SAS slot", async () => {
  const db = tab(freshFactory());
  const o = await owner(db);
  for (let n = 0; n < 5; n += 1) {
    await beginTrial(o, { origin, role: "d1", mode: "qr", deviceKey: key, now: n });
  }
  expect(await loadSasBudget(db, origin, "d1")).toBeUndefined();
  db.close();
});

test("the fourth SAS start in 24 hours is refused and the slot returns after 24 hours", async () => {
  const db = tab(freshFactory());
  const o = await owner(db);
  const t0 = 1_000_000;
  for (let n = 1; n <= 3; n += 1) await beginTrial(o, sas(t0 + n * 1000, n));
  const refused = await rejection(beginTrial(o, sas(t0 + 5000, 4)));
  expect(refused.code).toBe("budget_exhausted");
  expect(refused.retryAt).toBe(t0 + 1000 + SAS_START_WINDOW_MS);
  // the refused start recorded nothing: its sid is not spent and the generation did not move
  expect(await loadUsedSids(db, origin)).toEqual([sid(1), sid(2), sid(3)]);
  expect((await loadTrial(db, origin, "d2"))?.generation).toBe(3);
  // just before 24 hours: still refused. At 24 hours: exactly one slot returns.
  await rejection(beginTrial(o, sas(t0 + 1000 + SAS_START_WINDOW_MS - 1, 4)));
  await beginTrial(o, sas(t0 + 1000 + SAS_START_WINDOW_MS, 4));
  await rejection(beginTrial(o, sas(t0 + 1000 + SAS_START_WINDOW_MS + 1, 5)));
  db.close();
});

test("failure, cancellation and success all keep the slot spent, across reload and tabs", async () => {
  const factory = freshFactory();
  const first = tab(factory);
  const firstOwner = await owner(first);
  await beginTrial(firstOwner, sas(1000, 1));
  await closeTrial(firstOwner, origin, "d2", 1, "cancelled");
  await beginTrial(firstOwner, sas(2000, 2));
  first.close();
  // reload: a new connection to the same database sees the same budget
  const reloaded = tab(factory);
  const reloadedOwner = await owner(reloaded);
  await beginTrial(reloadedOwner, sas(3000, 3));
  await closeTrial(reloadedOwner, origin, "d2", 3, "done");
  expect((await loadSasBudget(reloaded, origin, "d2"))?.starts).toEqual([1000, 2000, 3000]);
  // a second tab (connection) cannot get another start
  const other = tab(factory);
  const otherOwner = await owner(other);
  expect((await rejection(beginTrial(otherOwner, sas(4000, 4)))).code).toBe("budget_exhausted");
  // changing mode, key or sid does not return slots
  await rejection(beginTrial(otherOwner, { ...sas(4000, 9), deviceKey: hex(8) }));
  reloaded.close();
  other.close();
});

test("each role has its own budget but they share the used-sid history", async () => {
  const db = tab(freshFactory());
  const o = await owner(db);
  for (let n = 1; n <= 3; n += 1) await beginTrial(o, sas(1000 + n, n, "d2"));
  await beginTrial(o, sas(2000, 4, "d1"));
  // D1 cannot join a sid this profile already used for D2
  expect((await rejection(beginTrial(o, sas(2001, 1, "d1")))).code).toBe("sid_reused");
  db.close();
});

test("a used sid is refused even after its slot would have returned", async () => {
  const db = tab(freshFactory());
  const o = await owner(db);
  await beginTrial(o, sas(1000, 1));
  const later = 1000 + SAS_START_WINDOW_MS + 1;
  expect((await rejection(beginTrial(o, sas(later, 1)))).code).toBe("sid_reused");
  expect((await loadTrial(db, origin, "d2"))?.generation).toBe(1);
  await beginTrial(o, sas(later, 2));
  db.close();
});

test("a clock that moved back stops SAS starts but not QR", async () => {
  const db = tab(freshFactory());
  const o = await owner(db);
  await beginTrial(o, sas(10_000, 1));
  expect((await rejection(beginTrial(o, sas(9_999, 2)))).code).toBe("clock_rewound");
  await beginTrial(o, sas(10_000, 3));
  await beginTrial(o, { origin, role: "d2", mode: "qr", deviceKey: key, now: 5 });
  db.close();
});

test("storage that cannot be read or written refuses to start", async () => {
  const factory = freshFactory();
  const db = tab(factory);
  const o = await owner(db);
  const raw = await db.db();
  await new Promise<void>((resolve, reject) => {
    const tx = raw.transaction("meta", "readwrite");
    tx.objectStore("meta").put({ starts: "bad" }, `sas-budget:${origin}:d2`);
    tx.addEventListener("complete", () => {
      resolve();
    });
    tx.addEventListener("error", () => {
      reject(new Error("raw put failed"));
    });
  });
  expect((await rejection(beginTrial(o, sas(1, 1)))).code).toBe("storage_failed");
  expect(await loadTrial(db, origin, "d2")).toBeUndefined();
  db.close();
});

const record = (generation: number, purpose: "user" | "signer"): StartRecord => ({
  origin,
  k1: hex(1),
  k2: hex(2),
  accountId: hex(3),
  generation,
  purpose,
  startOp: hex(generation + 10),
  lastTs: 100,
  enrollmentId: null,
  expiresAt: null,
  pairId: null,
  resolved: false,
});

test("start records are keyed by K2 and kept as first written", async () => {
  const db = tab(freshFactory());
  const o = await owner(db);
  await saveStartRecord(o, record(1, "user"));
  await saveStartRecord(o, { ...record(1, "user"), startOp: hex(99) });
  await saveStartRecord(o, record(1, "signer"));
  await saveStartRecord(o, { ...record(2, "user"), k2: hex(9) });
  await updateStartRecord(o, origin, hex(2), 1, "user", (value) => ({
    ...value,
    lastTs: 200,
    enrollmentId: hex(5),
  }));
  const listed = await listStartRecords(db, origin, hex(2));
  expect(listed.map((value) => [value.generation, value.purpose, value.lastTs])).toEqual([
    [1, "signer", 100],
    [1, "user", 200],
  ]);
  expect(listed[1]?.startOp).toBe(hex(11));
  await expect(updateStartRecord(o, origin, hex(2), 7, "user", (value) => value)).rejects.toThrow(
    "missing start record",
  );
  db.close();
});

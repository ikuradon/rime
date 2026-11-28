/* oxlint-disable eslint/max-lines-per-function, import/max-dependencies, promise/always-return, vitest/no-conditional-in-test -- 差し戻し 2（t110-2 の R1・R2）の回帰試験。書込みの境界を一つずつ確かめる */
import { expect, test } from "vite-plus/test";
import {
  listStartRecords,
  loadOp,
  readShare,
  saveOp,
  saveStartRecord,
  type StartRecord,
} from "../storage/index.ts";
import { createShareStore } from "../storage/share-store.ts";
import { saveEnrollmentSealed, loadEnrollment } from "../storage/index.ts";
import { hex } from "../storage/test-support.ts";
import { lockName } from "./lock.ts";
import { newProfile } from "./integration-support.ts";
import { Trial } from "./trial.ts";

const origin = "https://rime.example";
const key = hex(7);

/** The gate of the open generation, built from what the trial exposes. */
function gateOf(trial: Trial) {
  return { origin, role: "d2" as const, generation: trial.generation };
}

async function open() {
  const profile = newProfile(origin);
  const trial = await Trial.acquire(profile.env(), "d2", key);
  await trial.begin("qr");
  return { profile, trial };
}

async function refused(promise: Promise<unknown>): Promise<void> {
  const error: unknown = await promise.then(
    () => {},
    (cause: unknown) => cause,
  );
  expect(error).toMatchObject({ name: "GateClosedError" });
}

// R2: the real writes carry the generation, and the check and the write are one transaction.
test("the share write of a closed generation is refused inside its own transaction", async () => {
  const { profile, trial } = await open();
  const store = createShareStore(profile.db, gateOf(trial));
  await store.write(hex(1), Uint8Array.from([1, 2, 3]));
  expect(await readShare(profile.db, hex(1))).toEqual(Uint8Array.from([1, 2, 3]));
  await trial.close("switch");
  await refused(store.write(hex(2), Uint8Array.from([9])));
  expect(await readShare(profile.db, hex(2))).toBeNull();
});

test("a durable operation is saved only while its generation is open", async () => {
  const { profile, trial } = await open();
  const gate = gateOf(trial);
  await saveOp(profile.db, hex(3), { kind: "k", detail: Uint8Array.from([1]) }, gate);
  expect(await loadOp(profile.db, hex(3))).not.toBeNull();
  await trial.close("switch");
  await refused(saveOp(profile.db, hex(4), { kind: "k", detail: Uint8Array.from([2]) }, gate));
  expect(await loadOp(profile.db, hex(4))).toBeNull();
});

test("the sealed contribution and the start record are written only while the generation is open", async () => {
  const { profile, trial } = await open();
  const gate = gateOf(trial);
  const record = (id: number): StartRecord => ({
    origin,
    k1: hex(1),
    k2: hex(2),
    accountId: hex(3),
    generation: gate.generation,
    purpose: id === 1 ? "user" : "signer",
    startOp: hex(10 + id),
    lastTs: 1,
    enrollmentId: null,
    expiresAt: null,
    pairId: null,
    resolved: false,
  });
  await saveStartRecord(profile.db, record(1), gate);
  await saveEnrollmentSealed(
    profile.db,
    hex(5),
    { forServer: Uint8Array.from([1]), envelope: Uint8Array.from([2]) },
    gate,
  );
  await trial.close("switch");
  await refused(saveStartRecord(profile.db, record(2), gate));
  await refused(
    saveEnrollmentSealed(
      profile.db,
      hex(6),
      { forServer: Uint8Array.from([1]), envelope: Uint8Array.from([2]) },
      gate,
    ),
  );
  expect(
    (await listStartRecords(profile.db, origin, hex(2))).map((entry) => entry.purpose),
  ).toEqual(["user"]);
  expect(await loadEnrollment(profile.db, hex(5))).not.toBeNull();
  expect(await loadEnrollment(profile.db, hex(6))).toBeNull();
});

test("a newer generation is not written to by an older gate", async () => {
  const { profile, trial } = await open();
  const old = gateOf(trial);
  await trial.close("switch");
  const next = await Trial.acquire(profile.env(), "d2", key);
  await next.begin("qr");
  await refused(saveOp(profile.db, hex(8), { kind: "k" }, old));
  await saveOp(profile.db, hex(8), { kind: "k" }, gateOf(next));
  expect(await loadOp(profile.db, hex(8))).not.toBeNull();
});

// R1: a cleanup that never finishes does not keep the lock.
test("a cleanup that hangs releases the lock after its limit and reports it", async () => {
  const profile = newProfile(origin);
  const trial = await Trial.acquire({ ...profile.env(), cleanupLimitMs: 60 }, "d1", key);
  await trial.begin("qr");
  const closing = trial.close("page-closed", () => new Promise<void>(() => {}));
  const outcome = closing.then(
    () => "done",
    (error: unknown) => (error instanceof Error ? error.message : "other"),
  );
  await new Promise<void>((done) => {
    setTimeout(done, 20);
  });
  expect(profile.locks.isHeld(lockName(origin))).toBe(true);
  expect(await outcome).toBe("pairing_cleanup_timeout");
  expect(profile.locks.isHeld(lockName(origin))).toBe(false);
});

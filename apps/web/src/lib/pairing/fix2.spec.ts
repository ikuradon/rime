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
  const store = createShareStore(trial.writer());
  await store.write(hex(1), Uint8Array.from([1, 2, 3]));
  expect(await readShare(profile.db, hex(1))).toEqual(Uint8Array.from([1, 2, 3]));
  await trial.close("switch");
  await refused(store.write(hex(2), Uint8Array.from([9])));
  expect(await readShare(profile.db, hex(2))).toBeNull();
});

test("a durable operation is saved only while its generation is open", async () => {
  const { profile, trial } = await open();
  const writer = trial.writer();
  await saveOp(writer, hex(3), { kind: "k", detail: Uint8Array.from([1]) });
  expect(await loadOp(profile.db, hex(3))).not.toBeNull();
  await trial.close("switch");
  await refused(saveOp(writer, hex(4), { kind: "k", detail: Uint8Array.from([2]) }));
  expect(await loadOp(profile.db, hex(4))).toBeNull();
});

test("the sealed contribution and the start record are written only while the generation is open", async () => {
  const { profile, trial } = await open();
  const writer = trial.writer();
  const record = (id: number): StartRecord => ({
    origin,
    k1: hex(1),
    k2: hex(2),
    accountId: hex(3),
    generation: trial.generation,
    purpose: id === 1 ? "user" : "signer",
    startOp: hex(10 + id),
    lastTs: 1,
    enrollmentId: null,
    expiresAt: null,
    pairId: null,
    resolved: false,
  });
  await saveStartRecord(writer, record(1));
  await saveEnrollmentSealed(writer, hex(5), {
    forServer: Uint8Array.from([1]),
    envelope: Uint8Array.from([2]),
  });
  await trial.close("switch");
  await refused(saveStartRecord(writer, record(2)));
  await refused(
    saveEnrollmentSealed(writer, hex(6), {
      forServer: Uint8Array.from([1]),
      envelope: Uint8Array.from([2]),
    }),
  );
  expect(
    (await listStartRecords(profile.db, origin, hex(2))).map((entry) => entry.purpose),
  ).toEqual(["user"]);
  expect(await loadEnrollment(profile.db, hex(5))).not.toBeNull();
  expect(await loadEnrollment(profile.db, hex(6))).toBeNull();
});

test("a newer generation is not written to by an older gate", async () => {
  const { profile, trial } = await open();
  const old = trial.writer();
  await trial.close("switch");
  const next = await Trial.acquire(profile.env(), "d2", key);
  await next.begin("qr");
  await refused(saveOp(old, hex(8), { kind: "k" }));
  await saveOp(next.writer(), hex(8), { kind: "k" });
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

/* oxlint-disable eslint/max-lines, eslint/max-lines-per-function, import/max-dependencies, vitest/no-conditional-in-test, vitest/no-conditional-expect, vitest/prefer-describe-function-title -- every write path of the gateway against every way its owner or generation can end: one table */
import { describe, expect, test } from "vite-plus/test";
import { putMeta, dropMeta } from "../account/recovery-state.ts";
import { applyRevocationNotice } from "../storage/revocation.ts";
import {
  appendKnownShare,
  beginTrial,
  bindDeviceKeyToAccount,
  clearPairingIdentity,
  closeTrial,
  completeOp,
  createShareStore,
  deleteEnrollment,
  deleteRemnantIfUnchanged,
  GUARDED_STORES,
  PairingLease,
  quarantineShare,
  saveDeviceKey,
  saveEnrollmentContribution,
  saveEnrollmentEnvelope,
  saveEnrollmentSealed,
  saveOp,
  savePairingIdentity,
  saveStartRecord,
  updateStartRecord,
  type DbSource,
  type PairingIdentity,
  type StartRecord,
  type Writer,
} from "../storage/index.ts";
import { hex, tab, testWriter } from "../storage/test-support.ts";
import { newProfile, type Profile } from "./integration-support.ts";
import { Trial } from "./trial.ts";

const origin = "https://rime.example";
const key = hex(1);
const account = hex(2);
const verifying = `02${hex(3)}`;

const identity: PairingIdentity = {
  accountId: account,
  senderKey: hex(4),
  anchor: Uint8Array.from([1, 2, 3]),
  user: { enrollmentId: hex(5), pairId: hex(6), groupKey: hex(7) },
  signer: { enrollmentId: hex(8), pairId: hex(9), groupKey: hex(10) },
};

const startRecord = (generation: number): StartRecord => ({
  origin,
  k1: hex(20),
  k2: hex(21),
  accountId: account,
  generation,
  purpose: "user",
  startOp: hex(22),
  lastTs: 1,
  enrollmentId: null,
  expiresAt: null,
  pairId: null,
  resolved: false,
});

/** Everything the gateway guards, as it is right now. */
async function dump(db: DbSource): Promise<Record<string, unknown>> {
  const raw = await db.db();
  const out: Record<string, unknown> = {};
  for (const name of GUARDED_STORES) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- one store at a time
    out[name] = await new Promise<unknown>((resolve, reject) => {
      const tx = raw.transaction(name, "readonly");
      const store = tx.objectStore(name);
      const keys = store.getAllKeys();
      const values = store.getAll();
      tx.addEventListener("complete", () => {
        resolve({ keys: keys.result, values: values.result });
      });
      tx.addEventListener("error", () => {
        reject(tx.error ?? new Error("dump failed"));
      });
    });
  }
  return out;
}

/** What each path finds when it runs: the rows it would touch exist. */
async function seed(db: DbSource): Promise<void> {
  const w = testWriter(db);
  await saveDeviceKey(w, key, Uint8Array.from([9, 9]));
  await savePairingIdentity(w, origin, key, identity);
  await saveOp(w, hex(30), { kind: "seed", detail: null });
  await saveEnrollmentContribution(w, hex(31), {
    forServer: Uint8Array.from([1]),
    forNewDevice: Uint8Array.from([2]),
  });
  await createShareStore(w).write(hex(32), Uint8Array.from([5, 5]));
}

interface WritePath {
  name: string;
  run(w: Writer, ctx: { generation: number }): Promise<unknown>;
}

const PATHS: WritePath[] = [
  { name: "device key", run: (w) => saveDeviceKey(w, hex(40), Uint8Array.from([1, 2])) },
  { name: "account binding", run: (w) => bindDeviceKeyToAccount(w, key, account) },
  { name: "pin (save)", run: (w) => savePairingIdentity(w, origin, key, { ...identity }) },
  { name: "pin (clear)", run: (w) => clearPairingIdentity(w, origin, key) },
  { name: "known share", run: (w) => appendKnownShare(w, account, verifying) },
  { name: "durable op (save)", run: (w) => saveOp(w, hex(41), { kind: "k", detail: null }) },
  { name: "durable op (complete)", run: (w) => completeOp(w, hex(30)) },
  {
    name: "enrollment contribution",
    run: (w) =>
      saveEnrollmentContribution(w, hex(42), {
        forServer: Uint8Array.from([1]),
        forNewDevice: Uint8Array.from([2]),
      }),
  },
  {
    name: "enrollment envelope",
    run: (w) => saveEnrollmentEnvelope(w, hex(31), Uint8Array.from([7])),
  },
  {
    name: "enrollment sealed",
    run: (w) =>
      saveEnrollmentSealed(w, hex(43), {
        forServer: Uint8Array.from([1]),
        envelope: Uint8Array.from([2]),
      }),
  },
  { name: "enrollment delete", run: (w) => deleteEnrollment(w, hex(31)) },
  { name: "share (write)", run: (w) => createShareStore(w).write(hex(44), Uint8Array.from([1])) },
  {
    name: "share (delete remnant)",
    run: (w) => deleteRemnantIfUnchanged(w, hex(32), Uint8Array.from([5, 5])),
  },
  {
    name: "share (quarantine)",
    run: (w) => quarantineShare(w, hex(32), Uint8Array.from([5, 5]), "other"),
  },
  {
    name: "trial, budget and used sids (begin)",
    run: (w) =>
      beginTrial(w, {
        origin,
        role: "d1",
        mode: "sas",
        deviceKey: key,
        now: 5_000,
        sid: "ab".repeat(16),
      }),
  },
  {
    name: "trial (close)",
    run: (w, ctx) => closeTrial(w, origin, "d2", ctx.generation, "x"),
  },
  {
    name: "start record (save)",
    run: (w, ctx) => saveStartRecord(w, startRecord(ctx.generation + 5)),
  },
  {
    name: "start record (update)",
    run: (w, ctx) =>
      updateStartRecord(w, origin, hex(21), ctx.generation, "user", (value) => ({
        ...value,
        lastTs: 99,
      })),
  },
  { name: "handoff state (put)", run: (w) => putMeta(w, "recovery-slot:x", { a: 1 }) },
  { name: "handoff state (drop)", run: (w) => dropMeta(w, "recovery-browser:seed") },
  {
    name: "revocation notice",
    run: (w) =>
      applyRevocationNotice(
        w,
        key,
        { device_key: key, account_id: account, revoked_pairs: [hex(32)], revoked_at: 0 },
        () => true,
      ),
  },
];

type Scenario = "closed generation" | "another owner" | "expired" | "reload" | "leave";
const SCENARIOS: Scenario[] = ["closed generation", "another owner", "expired", "reload", "leave"];
type Kind = "generation" | "owner";

interface Arranged {
  writer: Writer;
  db: DbSource;
  generation: number;
}

/** A trial that owns the profile, with its writers made, and then the scenario happens to it. */
async function arrange(kind: Kind, scenario: Scenario): Promise<Arranged> {
  const profile: Profile = newProfile(origin);
  const trial = await Trial.acquire(profile.env(), "d2", key);
  const begun = await trial.begin("qr");
  const generation = begun.generation;
  await seed(profile.db);
  await saveStartRecord(trial.writer(), startRecord(generation));
  await putMeta(testWriter(profile.db), "recovery-browser:seed", { deviceKey: key });
  let writer = kind === "generation" ? trial.writer() : trial.ownerWriter();
  switch (scenario) {
    case "closed generation": {
      // The generation ends; the tab still holds the lock (a cleanup is what runs now).
      await closeTrial(trial.ownerWriter(), origin, "d2", generation, "switch");
      break;
    }
    case "another owner": {
      // Another tab took the pairing right over (the previous holder is gone without a release).
      await PairingLease.acquire(profile.db, origin);
      break;
    }
    case "expired": {
      writer = writer.within(() => true);
      break;
    }
    case "leave": {
      // The page ends: the trial closes itself, gives the lease and then the lock up.
      const lifetime = new AbortController();
      trial.bindLifetime(lifetime.signal);
      lifetime.abort();
      await trial.closeSettled("page-closed");
      break;
    }
    case "reload": {
      const lifetime = new AbortController();
      trial.bindLifetime(lifetime.signal);
      lifetime.abort();
      await trial.closeSettled("page-closed");
      // The reloaded page, on a new connection, owns the profile and opens the next generation.
      const next = await Trial.acquire({ ...profile.env(), db: tab(profile.factory) }, "d2", key);
      await next.begin("qr");
      break;
    }
  }
  return { writer, db: profile.db, generation };
}

/** A generation writer is never allowed; an owner writer only while its lease is held (a cleanup). */
function allowed(kind: Kind, scenario: Scenario): boolean {
  return kind === "owner" && (scenario === "closed generation" || scenario === "expired");
}

describe("every write path × every way the owner or the generation ends", () => {
  describe.each(["generation", "owner"] as const)("%s writer", (kind) => {
    describe.each(PATHS)("$name", (path) => {
      test.each(SCENARIOS)("%s", async (scenario) => {
        const { writer, db, generation } = await arrange(kind, scenario);
        const before = await dump(db);
        const attempt = path.run(writer, { generation });
        if (allowed(kind, scenario)) {
          await expect(attempt).resolves.not.toThrow();
          return;
        }
        await expect(attempt).rejects.toMatchObject({ name: "GateClosedError" });
        // Nothing was written, whatever the path.
        expect(await dump(db)).toEqual(before);
      });
    });
  });

  test("a writer for a flow that is not a pairing trial is not tied to a lease, and says why", async () => {
    const profile = newProfile(origin);
    const w = testWriter(profile.db);
    expect(w.kind).toBe("standalone");
    await expect(saveDeviceKey(w, hex(50), Uint8Array.from([1]))).resolves.toBeUndefined();
  });
});

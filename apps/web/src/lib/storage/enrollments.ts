import { assertBytes, assertHex32, copyBytes } from "./bytes.ts";
import { commit, onSuccess, transact, type DbSource } from "./db.ts";
import { withGate, type TrialGate } from "./pairing-trials.ts";
import { isEnrollmentRecord, row } from "./records.ts";
import { STORES, type EnrollmentRecord } from "./schema.ts";

function clone(record: EnrollmentRecord): EnrollmentRecord {
  return {
    ...record,
    forServer: copyBytes(record.forServer),
    forNewDevice: copyBytes(record.forNewDevice),
    envelope: record.envelope === null ? null : copyBytes(record.envelope),
  };
}

/**
 * Saves D1's contribution (the output of `reshareStart`) **before it is
 * sent**, and returns what is stored. The first writer wins: if a record for
 * this enrollment already exists (a retry, another tab), its bytes are
 * returned and the caller must send those, not the ones it just computed.
 * Resolves after the commit.
 */
export async function saveEnrollmentContribution(
  source: DbSource,
  enrollmentId: string,
  contribution: { forServer: Uint8Array; forNewDevice: Uint8Array },
): Promise<EnrollmentRecord> {
  assertHex32(enrollmentId, "enrollment id");
  assertBytes(contribution.forServer, "forServer");
  assertBytes(contribution.forNewDevice, "forNewDevice");
  const fresh: EnrollmentRecord = {
    enrollmentId,
    forServer: copyBytes(contribution.forServer),
    forNewDevice: copyBytes(contribution.forNewDevice),
    envelope: null,
    createdAt: Date.now(),
  };
  const stored = await transact<EnrollmentRecord>(
    source,
    [STORES.enrollments],
    "readwrite",
    fresh,
    (tx, done, fail) => {
      const store = tx.objectStore(STORES.enrollments);
      onSuccess(store.get(enrollmentId), (value) => {
        try {
          const existing = row(value, isEnrollmentRecord, "enrollment");
          if (existing === undefined) {
            store.put(fresh, enrollmentId);
          } else {
            done(existing);
          }
        } catch (error) {
          fail(error);
        }
      });
    },
  );
  return clone(stored);
}

/**
 * Saves D1's contribution in its sendable form: the server's part and the box that is already
 * sealed for the new device. The plaintext of the box (secret share material) is never stored.
 * The first writer wins, as for `saveEnrollmentContribution`.
 */
export async function saveEnrollmentSealed(
  source: DbSource,
  enrollmentId: string,
  sealed: { forServer: Uint8Array; envelope: Uint8Array },
  gate?: TrialGate,
): Promise<EnrollmentRecord> {
  assertHex32(enrollmentId, "enrollment id");
  assertBytes(sealed.forServer, "forServer");
  assertBytes(sealed.envelope, "envelope");
  const fresh: EnrollmentRecord = {
    enrollmentId,
    forServer: copyBytes(sealed.forServer),
    forNewDevice: new Uint8Array(0),
    envelope: copyBytes(sealed.envelope),
    createdAt: Date.now(),
  };
  const stored = await transact<EnrollmentRecord>(
    source,
    gate === undefined ? [STORES.enrollments] : [STORES.enrollments, STORES.meta],
    "readwrite",
    fresh,
    (tx, done, fail) => {
      const store = tx.objectStore(STORES.enrollments);
      withGate(tx, gate, fail, () => {
        onSuccess(store.get(enrollmentId), (value) => {
          try {
            const existing = row(value, isEnrollmentRecord, "enrollment");
            if (existing === undefined) store.put(fresh, enrollmentId);
            else done(existing);
          } catch (error) {
            fail(error);
          }
        });
      });
    },
  );
  return clone(stored);
}

/**
 * Saves the sealed bundle for the new device and returns the stored envelope
 * (the first one saved; a retry re-sends it unchanged).
 */
export async function saveEnrollmentEnvelope(
  source: DbSource,
  enrollmentId: string,
  envelope: Uint8Array,
): Promise<Uint8Array> {
  assertHex32(enrollmentId, "enrollment id");
  assertBytes(envelope, "envelope");
  const own = copyBytes(envelope);
  const stored = await transact<Uint8Array>(
    source,
    [STORES.enrollments],
    "readwrite",
    own,
    (tx, done, fail) => {
      const store = tx.objectStore(STORES.enrollments);
      onSuccess(store.get(enrollmentId), (value) => {
        try {
          const existing = row(value, isEnrollmentRecord, "enrollment");
          if (existing === undefined) {
            fail(new Error("no such enrollment"));
          } else if (existing.envelope === null) {
            store.put({ ...existing, envelope: own }, enrollmentId);
          } else {
            done(existing.envelope);
          }
        } catch (error) {
          fail(error);
        }
      });
    },
  );
  return copyBytes(stored);
}

export async function loadEnrollment(
  source: DbSource,
  enrollmentId: string,
): Promise<EnrollmentRecord | null> {
  assertHex32(enrollmentId, "enrollment id");
  const found = await transact<EnrollmentRecord | null>(
    source,
    [STORES.enrollments],
    "readonly",
    null,
    (tx, done, fail) => {
      onSuccess(tx.objectStore(STORES.enrollments).get(enrollmentId), (value) => {
        try {
          done(row(value, isEnrollmentRecord, "enrollment") ?? null);
        } catch (error) {
          fail(error);
        }
      });
    },
  );
  return found === null ? null : clone(found);
}

/** Discards the contribution when the enrollment ends (done or cancelled). */
export async function deleteEnrollment(source: DbSource, enrollmentId: string): Promise<void> {
  assertHex32(enrollmentId, "enrollment id");
  await commit(source, [STORES.enrollments], (tx) => {
    tx.objectStore(STORES.enrollments).delete(enrollmentId);
  });
}

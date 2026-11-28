import { assertBytes, assertHex32, copyBytes } from "./bytes.ts";
import { onSuccess, transact, type DbSource } from "./db.ts";
import { guardedCommit, guardedTransact, type Writer } from "./gateway.ts";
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
  writer: Writer,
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
  const stored = await guardedTransact<EnrollmentRecord>(
    writer,
    [STORES.enrollments],
    fresh,
    (w, done, fail) => {
      onSuccess(w.read(STORES.enrollments).get(enrollmentId), (value) => {
        try {
          const existing = row(value, isEnrollmentRecord, "enrollment");
          if (existing === undefined) {
            w.write(STORES.enrollments, fresh, enrollmentId);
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
  writer: Writer,
  enrollmentId: string,
  sealed: { forServer: Uint8Array; envelope: Uint8Array },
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
  const stored = await guardedTransact<EnrollmentRecord>(
    writer,
    [STORES.enrollments],
    fresh,
    (w, done, fail) => {
      onSuccess(w.read(STORES.enrollments).get(enrollmentId), (value) => {
        try {
          const existing = row(value, isEnrollmentRecord, "enrollment");
          if (existing === undefined) w.write(STORES.enrollments, fresh, enrollmentId);
          else done(existing);
        } catch (error) {
          fail(error);
        }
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
  writer: Writer,
  enrollmentId: string,
  envelope: Uint8Array,
): Promise<Uint8Array> {
  assertHex32(enrollmentId, "enrollment id");
  assertBytes(envelope, "envelope");
  const own = copyBytes(envelope);
  const stored = await guardedTransact<Uint8Array>(
    writer,
    [STORES.enrollments],
    own,
    (w, done, fail) => {
      onSuccess(w.read(STORES.enrollments).get(enrollmentId), (value) => {
        try {
          const existing = row(value, isEnrollmentRecord, "enrollment");
          if (existing === undefined) {
            fail(new Error("no such enrollment"));
          } else if (existing.envelope === null) {
            w.write(STORES.enrollments, { ...existing, envelope: own }, enrollmentId);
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
export async function deleteEnrollment(writer: Writer, enrollmentId: string): Promise<void> {
  assertHex32(enrollmentId, "enrollment id");
  await guardedCommit(writer, [STORES.enrollments], (w) => {
    w.remove(STORES.enrollments, enrollmentId);
  });
}

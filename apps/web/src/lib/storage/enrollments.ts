import { assertBytes, assertHex32, copyBytes, sameBytes } from "./bytes.ts";
import { commit, onSuccess, transact, write, type DbSource } from "./db.ts";
import { isEnrollmentRecord, row } from "./records.ts";
import { STORES, type EnrollmentRecord, type OpRecord } from "./schema.ts";
import { compareDeleteOp } from "./ops.ts";
import { writerState, type Writer } from "./writer-source.ts";

function clone(record: EnrollmentRecord): EnrollmentRecord {
  return {
    ...record,
    forServer: copyBytes(record.forServer),
    envelope: copyBytes(record.envelope),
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
  contribution: { forServer: Uint8Array; envelope: Uint8Array },
): Promise<EnrollmentRecord> {
  assertHex32(enrollmentId, "enrollment id");
  assertBytes(contribution.forServer, "forServer");
  assertBytes(contribution.envelope, "sealed envelope");
  const fresh: EnrollmentRecord = {
    v: 5,
    enrollmentId,
    forServer: copyBytes(contribution.forServer),
    envelope: copyBytes(contribution.envelope),
    createdAt: Date.now(),
  };
  const stored = await write<EnrollmentRecord>(source, "enrollment", fresh, (tx, done, fail) => {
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
  });
  return clone(stored);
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
  await commit(source, "enrollment", (tx) => {
    tx.objectStore(STORES.enrollments).delete(enrollmentId);
  });
}

export function compareDeleteEnrollment(store: IDBObjectStore, expected: EnrollmentRecord): void {
  onSuccess<unknown>(store.get(expected.enrollmentId), (raw) => {
    const saved = row(raw, isEnrollmentRecord, "enrollment");
    if (
      saved?.enrollmentId === expected.enrollmentId &&
      saved.createdAt === expected.createdAt &&
      sameBytes(saved.forServer, expected.forServer) &&
      sameBytes(saved.envelope, expected.envelope)
    )
      store.delete(expected.enrollmentId);
  });
}

/** Delete only the saved rows of a verified, completed kit reshare. */
export function finishOfferedReshare(
  writer: Writer,
  id: string,
  expected: {
    enrollment: EnrollmentRecord | null;
    start: OpRecord | null;
    contribution: OpRecord | null;
  },
): Promise<void> {
  const state = writerState(writer);
  if (state?.kind !== "offer" || state.current.key === null)
    throw new TypeError("offer Writer required");
  const prefix = `${state.origin} ${state.current.key} POST `;
  const { enrollment, start, contribution } = expected;
  if (
    (enrollment !== null && enrollment.enrollmentId !== id) ||
    (start !== null && start.kind !== prefix + "/v1/enrollments") ||
    (contribution !== null && contribution.kind !== prefix + `/v1/enrollments/${id}/messages`)
  )
    throw new TypeError("reshare finish scope mismatch");
  return commit(writer, "reshare-finish", (tx) => {
    const ops = tx.objectStore(STORES.ops);
    if (start !== null) compareDeleteOp(ops, start);
    if (contribution !== null) compareDeleteOp(ops, contribution);
    if (enrollment !== null)
      compareDeleteEnrollment(tx.objectStore(STORES.enrollments), enrollment);
  });
}

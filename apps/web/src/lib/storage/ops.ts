import { assertHex32, copyBytes, sameBytes } from "./bytes.ts";
import { commit, onSuccess, transact, write, type DbSource } from "./db.ts";
import { isOpRecord, row } from "./records.ts";
import { STORES, type OpRecord } from "./schema.ts";

function clone(record: OpRecord): OpRecord {
  return { ...record, detail: record.detail === null ? null : copyBytes(record.detail) };
}

/**
 * Remembers an `op_id` before the request is sent (architecture 4.1). The
 * first record wins and is returned, so a retry after a reload or from another
 * tab reuses the same id and `kind`/`detail`. Resolves after the commit.
 */
export async function saveOp(
  source: DbSource,
  opId: string,
  info: { kind: string; detail?: Uint8Array | null },
): Promise<OpRecord> {
  assertHex32(opId, "op id");
  const fresh: OpRecord = {
    opId,
    kind: info.kind,
    detail: info.detail === undefined || info.detail === null ? null : copyBytes(info.detail),
    createdAt: Date.now(),
  };
  const stored = await write<OpRecord>(source, "operation", fresh, (tx, done, fail) => {
    const store = tx.objectStore(STORES.ops);
    onSuccess(store.get(opId), (value) => {
      try {
        const existing = row(value, isOpRecord, "op");
        if (existing === undefined) {
          store.put(fresh, opId);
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

export async function loadOp(source: DbSource, opId: string): Promise<OpRecord | null> {
  assertHex32(opId, "op id");
  const found = await transact<OpRecord | null>(
    source,
    [STORES.ops],
    "readonly",
    null,
    (tx, done, fail) => {
      onSuccess(tx.objectStore(STORES.ops).get(opId), (value) => {
        try {
          done(row(value, isOpRecord, "op") ?? null);
        } catch (error) {
          fail(error);
        }
      });
    },
  );
  return found === null ? null : clone(found);
}

/** Every op still waiting for its response, oldest first. */
export async function listOps(source: DbSource): Promise<OpRecord[]> {
  const records = await transact<OpRecord[]>(
    source,
    [STORES.ops],
    "readonly",
    [],
    (tx, done, fail) => {
      onSuccess(tx.objectStore(STORES.ops).getAll(), (values) => {
        try {
          done(values.flatMap((value: unknown) => row(value, isOpRecord, "op") ?? []));
        } catch (error) {
          fail(error);
        }
      });
    },
  );
  return records.map((record) => clone(record)).toSorted((a, b) => a.createdAt - b.createdAt);
}

/**
 * Forgets the `op_id`. Call it only after the response has been received
 * **and saved**; before that the id must stay so a retry reuses it.
 */
export async function completeOp(source: DbSource, opId: string): Promise<void> {
  assertHex32(opId, "op id");
  await commit(source, "operation", (tx) => {
    tx.objectStore(STORES.ops).delete(opId);
  });
}

export function compareDeleteOp(store: IDBObjectStore, expected: OpRecord): void {
  onSuccess<unknown>(store.get(expected.opId), (raw) => {
    const saved = row(raw, isOpRecord, "op");
    if (
      saved?.opId === expected.opId &&
      saved.kind === expected.kind &&
      saved.createdAt === expected.createdAt &&
      saved.qrProbe?.owner === expected.qrProbe?.owner &&
      saved.qrProbe?.generation === expected.qrProbe?.generation &&
      (saved.detail === null || expected.detail === null
        ? saved.detail === expected.detail
        : sameBytes(saved.detail, expected.detail))
    )
      store.delete(expected.opId);
  });
}

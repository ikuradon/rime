import { onSuccess, transact, write } from "./db.ts";
import type { Connection } from "./connection.ts";
import { STORES } from "./schema.ts";

let unpersistedFailures = 0;

export async function readDiagnosticFailures(db: Connection): Promise<number> {
  const persisted = await transact<number>(
    db,
    [STORES.workerDiagnostics],
    "readonly",
    0,
    (tx, done) => {
      onSuccess<unknown>(
        tx.objectStore(STORES.workerDiagnostics).get("write-failures"),
        (value) => {
          done(failureCount(value));
        },
      );
    },
    AbortSignal.timeout(2000),
  ).catch(() => 0);
  return persisted + unpersistedFailures;
}

export async function recordDiagnosticFailure(db: Connection): Promise<void> {
  try {
    // Attempt a separate transaction so the failed ring write cannot roll back the counter.
    await write(
      db,
      "diagnostics",
      undefined,
      (tx) => {
        const store = tx.objectStore(STORES.workerDiagnostics);
        onSuccess<unknown>(store.get("write-failures"), (value) => {
          store.put(failureCount(value) + 1, "write-failures");
        });
      },
      AbortSignal.timeout(2000),
    );
  } catch {
    unpersistedFailures += 1;
  }
}

function failureCount(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

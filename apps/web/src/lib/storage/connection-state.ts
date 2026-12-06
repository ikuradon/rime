import type { Connection } from "./connection.ts";
import { SchemaOutdatedError } from "./schema-errors.ts";
import { upgrade } from "./schema.ts";

interface ConnectionState {
  open(this: void): Promise<IDBDatabase>;
  close(this: void): void;
  /**
   * Stop reusing the cached native connection (B1: a call on it did not settle in time). Unlike `close`, the
   * lifetime stays: the database did not change, so Writers and current-device references stay valid. The old
   * connection is not closed here (a call that already holds it may still be starting its transaction); its own
   * `versionchange`/`close` listeners still close it.
   */
  forget(this: void): void;
  lifetime(this: void): AbortSignal;
  lockName?: string;
}

const states = new WeakMap<Connection, ConnectionState>();

export function installConnection(connection: Connection, state: ConnectionState): void {
  states.set(connection, state);
}

export function connectionState(connection: Connection): ConnectionState {
  const state = states.get(connection);
  if (state === undefined) throw new TypeError("invalid storage connection");
  return state;
}

function closeDatabase(db: IDBDatabase): void {
  db.close();
}

/** Cache one native connection and drop it on version change or browser close. */
// oxlint-disable-next-line eslint/max-lines-per-function -- One lifecycle applies to open, close and version change.
export function connect(
  requestOpen: () => IDBOpenDBRequest,
  onBlocked?: () => void,
): ConnectionState {
  let opened: Promise<IDBDatabase> | undefined;
  let lifetime = new AbortController();
  function invalidate(): void {
    lifetime.abort();
    lifetime = new AbortController();
  }
  function open(): Promise<IDBDatabase> {
    if (opened !== undefined) return opened;
    const pending = new Promise<IDBDatabase>((resolve, reject) => {
      const request = requestOpen();
      request.addEventListener("upgradeneeded", (event) => {
        if (request.transaction) upgrade(request.result, request.transaction, event.oldVersion);
      });
      request.addEventListener("success", () => {
        const db = request.result;
        const drop = (): void => {
          if (opened === pending) {
            opened = undefined;
            invalidate();
          }
          db.close();
        };
        db.addEventListener("versionchange", drop);
        db.addEventListener("close", drop);
        resolve(db);
      });
      request.addEventListener("blocked", () => {
        onBlocked?.();
      });
      request.addEventListener("error", () => {
        const { error } = request;
        reject(
          error?.name === "VersionError"
            ? new SchemaOutdatedError()
            : (error ?? new Error("could not open the database")),
        );
      });
    });
    opened = pending;
    void pending.catch(() => {
      if (opened === pending) opened = undefined;
    });
    return pending;
  }
  return {
    open,
    lifetime: () => lifetime.signal,
    forget() {
      opened = undefined;
    },
    close() {
      const pending = opened;
      opened = undefined;
      invalidate();
      void pending?.then(closeDatabase, () => {});
    },
  };
}

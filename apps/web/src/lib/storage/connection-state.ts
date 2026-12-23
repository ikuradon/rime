import type { Connection } from "./connection.ts";
import { SchemaOutdatedError } from "./schema-errors.ts";
import { upgrade } from "./schema.ts";

interface ConnectionState {
  open(this: void): Promise<IDBDatabase>;
  close(this: void): void;
  lifetime(this: void): AbortSignal;
  /**
   * t544: the browser ended a transaction of `db`, which therefore serves none any more. Close it now; the next `open`
   * makes a new one. The lifetime goes on: every transaction checks the rows it depends on again anyway.
   */
  replace(this: void, db: IDBDatabase): void;
  replaced(this: void, db: IDBDatabase): boolean;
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
  let held: IDBDatabase | undefined;
  const replaced = new WeakSet<IDBDatabase>();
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
            held = undefined;
            invalidate();
          }
          db.close();
        };
        if (opened === pending) held = db;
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
    replace(db) {
      // If its owner has closed it, nobody waits for another one.
      if (held === db) {
        replaced.add(db);
        opened = undefined;
        held = undefined;
      }
      db.close();
    },
    replaced: (db) => replaced.has(db),
    close() {
      const pending = opened;
      opened = undefined;
      held = undefined;
      invalidate();
      void pending?.then(closeDatabase, () => {});
    },
  };
}

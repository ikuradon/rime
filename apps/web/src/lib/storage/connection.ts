import type { DbSource } from "./db.ts";
import { SchemaOutdatedError } from "./schema-errors.ts";
import { DB_NAME, SCHEMA_VERSION, upgrade } from "./schema.ts";

export interface ConnectionOptions {
  name?: string;
  version?: number;
  factory?: IDBFactory;
  /**
   * Called when opening is waiting on another connection that has not closed
   * (an upgrade is blocked, or ours is). Show "close other Rime tabs" or retry.
   */
  onBlocked?: () => void;
}

async function closeWhenOpen(opened: Promise<IDBDatabase>): Promise<void> {
  (await opened).close();
}

function noop(): void {
  // nothing to do
}

/**
 * One tab's (or the Service Worker's) connection. It reopens after another
 * context upgraded the schema or the browser closed it, so a long-lived Service
 * Worker does not end up holding a dead handle.
 */
export class Connection implements DbSource {
  readonly #name: string;
  readonly #version: number;
  readonly #factory: IDBFactory;
  readonly #onBlocked: (() => void) | undefined;
  #opened: Promise<IDBDatabase> | null = null;

  constructor(options: ConnectionOptions = {}) {
    this.#name = options.name ?? DB_NAME;
    this.#version = options.version ?? SCHEMA_VERSION;
    this.#factory = options.factory ?? indexedDB;
    this.#onBlocked = options.onBlocked;
  }

  db(): Promise<IDBDatabase> {
    this.#opened ??= this.#open();
    return this.#opened;
  }

  close(): void {
    const opened = this.#opened;
    this.#opened = null;
    if (opened !== null) {
      closeWhenOpen(opened).catch(noop);
    }
  }

  #open(): Promise<IDBDatabase> {
    const opened = new Promise<IDBDatabase>((resolve, reject) => {
      const request = this.#factory.open(this.#name, this.#version);
      request.addEventListener("upgradeneeded", (event) => {
        if (request.transaction) upgrade(request.result, request.transaction, event.oldVersion);
      });
      request.addEventListener("success", () => {
        const db = request.result;
        const drop = (): void => {
          if (this.#opened === opened) {
            this.#opened = null;
          }
          db.close();
        };
        // Another context wants to upgrade: let go so it is not blocked, and
        // open again (at our version) on the next use.
        db.addEventListener("versionchange", drop);
        db.addEventListener("close", drop);
        resolve(db);
      });
      request.addEventListener("blocked", () => {
        this.#onBlocked?.();
      });
      request.addEventListener("error", () => {
        const { error } = request;
        // The database is already newer than this code: the page or Service
        // Worker running this bundle is out of date and must be reloaded.
        reject(
          error?.name === "VersionError"
            ? new SchemaOutdatedError()
            : (error ?? new Error("could not open the database")),
        );
      });
    });
    opened.catch(() => {
      // A failed open is retried on the next use.
      this.#opened = null;
    });
    return opened;
  }
}

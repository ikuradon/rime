import { connect, installConnection, connectionState } from "./connection-state.ts";
import { DB_NAME, SCHEMA_VERSION } from "./schema.ts";

export interface ConnectionOptions {
  name?: string;
  /**
   * Called when opening is waiting on another connection that has not closed
   * (an upgrade is blocked, or ours is). Show "close other Rime tabs" or retry.
   */
  onBlocked?: () => void;
}

/** A tab or worker connection. Handles stay inside the storage implementation. */
export class Connection {
  readonly #close = (): void => {
    connectionState(this).close();
  };

  constructor(options: ConnectionOptions = {}) {
    const name = options.name ?? DB_NAME;
    installConnection(
      this,
      connect(() => indexedDB.open(name, SCHEMA_VERSION), options.onBlocked),
    );
  }

  close(): void {
    this.#close();
  }
}

/** The platform check only reports availability; it never returns a factory. */
export function hasIndexedDb(globals: Record<string, unknown>): boolean {
  const factory = globals["indexedDB"];
  return (
    ((typeof factory === "object" && factory !== null) || typeof factory === "function") &&
    "open" in factory &&
    typeof factory.open === "function"
  );
}

// oxlint-disable eslint/max-lines-per-function -- the stub decides how each write ends
/*
 * t544: WebKit ends a write by itself (two storage servers wrote at once). That connection then serves nothing any
 * more, and neither does any other connection to the database until it is closed. The stub below does the same.
 */
import { IDBDatabase as FakeDatabase } from "fake-indexeddb";

/** `silent`: the browser ended the write, but this realm does not know it yet (or never hears of it). */
export type Ending = "commit" | "not stored" | "stored" | "silent";
// oxlint-disable-next-line typescript/unbound-method -- rebound to the intercepted database
const { transaction: start, close } = FakeDatabase.prototype;
let restore = (): void => {};

/** The browser ends nothing by itself any more. */
export function endWebkit(): void {
  restore();
}

function define(name: "transaction" | "close", value: unknown): void {
  Object.defineProperty(FakeDatabase.prototype, name, {
    configurable: true,
    writable: true,
    value,
  });
}

interface Stub {
  /** Runs in the abort event, once before and once after the storage layer's own listener. */
  turn?: () => void;
  /** Runs once the browser has ended the write, before its abort event. */
  ended?: () => void;
  /** Whether a transaction that was open beside the ended one still gets an event when it is aborted. */
  answers?: boolean;
  /** Only the connection of the ended write serves nothing any more: each worker has a storage server of its own. */
  alone?: boolean;
  /** Whether the browser ends the write that puts something at `key`, on the connection `db`. */
  cuts?: (key: IDBValidKey | undefined, db: IDBDatabase) => boolean;
}

/** Tells `put` the key of everything that `tx` puts. */
function watchPuts(tx: IDBTransaction, put: (key: IDBValidKey | undefined) => void): void {
  const open = tx.objectStore.bind(tx);
  Object.defineProperty(tx, "objectStore", {
    value: (name: string) => {
      const store = open(name);
      if (Object.hasOwn(store, "put")) return store;
      const own = store.put.bind(store);
      Object.defineProperty(store, "put", {
        value: (value: unknown, key?: IDBValidKey) => {
          const request = own(value, key);
          put(key);
          return request;
        },
      });
      return store;
    },
  });
}

/** `ending` says how each new write ends. */
export function webkit(
  ending: (stores: string[]) => Ending,
  { turn = () => {}, ended = () => {}, answers = true, alone = false, cuts }: Stub = {},
) {
  /** Connections with a write that the browser ended. They count until they are closed with nothing open on them. */
  const broken = new Set<IDBDatabase>();
  const running = new Map<IDBTransaction, IDBDatabase>();
  const seen = { writes: 0, startedOnBroken: 0, stuck: 0 };
  const never = { error: null, addEventListener() {}, abort() {}, objectStore: () => silent };
  const silent: object = new Proxy({}, { get: () => () => silent });
  /** What else is open on the connection goes no further, until it is aborted. */
  const stick = (tx: IDBTransaction): void => {
    seen.stuck += 1;
    const abort = tx.abort.bind(tx);
    Object.defineProperty(tx, "_start", { value: () => {} });
    if (!answers) Object.defineProperty(tx, "dispatchEvent", { value: () => true });
    Object.defineProperty(tx, "abort", {
      value: () => {
        abort();
        running.delete(tx);
      },
    });
  };
  const fall = (db: IDBDatabase, own?: IDBTransaction): void => {
    broken.add(db);
    if (own !== undefined) running.delete(own);
    for (const [tx, on] of running) if (on === db) stick(tx);
  };
  define("close", function patched(this: IDBDatabase) {
    if (![...running.values()].includes(this)) broken.delete(this);
    close.call(this);
  });
  define(
    "transaction",
    function patched(this: IDBDatabase, stores: string[], mode?: IDBTransactionMode) {
      const tx: IDBTransaction = start.call(this, stores, mode);
      if (alone ? broken.has(this) : broken.size > 0) {
        seen.startedOnBroken += 1;
        tx.abort();
        return never;
      }
      running.set(tx, this);
      for (const type of ["complete", "abort"])
        tx.addEventListener(type, () => {
          running.delete(tx);
        });
      if (mode !== "readwrite") return tx;
      seen.writes += 1;
      if (cuts !== undefined)
        watchPuts(tx, (key) => {
          if (!cuts(key, this)) return;
          queueMicrotask(() => {
            fall(this, tx);
            tx.abort();
          });
        });
      const end = ending(stores);
      if (end === "commit") return tx;
      if (end === "silent") {
        fall(this);
        return tx;
      }
      if (end === "not stored") {
        tx.addEventListener("abort", () => {
          turn();
        });
        queueMicrotask(() => {
          fall(this, tx);
          tx.addEventListener("abort", () => {
            turn();
          });
          tx.abort();
          ended();
        });
        return tx;
      }
      // The commit reached the file, but the browser reports an abort.
      const listen = tx.addEventListener.bind(tx);
      listen("complete", () => {
        fall(this, tx);
      });
      Object.defineProperty(tx, "addEventListener", {
        value: (type: string, listener: (event: Event) => void, options?: boolean) => {
          if (type === "abort") listen("complete", listener);
          else if (type !== "complete") listen(type, listener, options);
        },
      });
      return tx;
    },
  );
  restore = () => {
    define("transaction", start);
    define("close", close);
    restore = () => {};
  };
  return seen;
}

/** The first write on exactly these conditions ends as `end`, every other one commits. */
export function first(end: Ending, matches: (stores: string[]) => boolean = () => true) {
  let done = false;
  return (stores: string[]): Ending => {
    if (done || !matches(stores)) return "commit";
    done = true;
    return end;
  };
}

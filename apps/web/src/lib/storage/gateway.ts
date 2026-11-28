// oxlint-disable eslint/max-classes-per-file, eslint/max-lines -- the writer, its transaction view, the lease and the gate error are one contract
/**
 * The write gateway (architecture 4.5.2): the one way to write the pairing and account state in
 * IndexedDB (`GUARDED_STORES`).
 *
 * Every write goes through a `Writer`, which says who is writing:
 *
 * - `generation`: the tab that owns the profile's pairing right (a `PairingLease`, taken after the
 *   Web Lock) and one open generation of a trial. The transaction first reads the lease row and
 *   the trial row and goes on only if this tab still owns the lease and that generation is still
 *   the open one; otherwise it aborts with `GateClosedError` and nothing is written.
 * - `owner`: the lease alone. For what happens before a generation exists (choosing the device
 *   key) and after it ended (the cleanup of an old registration, which runs while the lock is
 *   still held). The cleanup's authority ends when the lease is released, so a cleanup that
 *   overruns its time limit can no longer write once the next owner may have started.
 * - `standalone`: a flow that is not a pairing trial (creating the first account, the recovery
 *   kit, a revocation notice). It needs no lease, and says why.
 *
 * A check and the writes it allows share one transaction, so no close, release or takeover can
 * come between them. `Writer` cannot be built outside this module (its constructor needs a
 * module-private seal), the guarded stores cannot be opened for writing any other way (`db.ts`
 * types refuse it), and an ESLint rule keeps `standaloneWriter` and `transactGuarded` out of the
 * rest of the code.
 */
import { onSuccess, transactGuarded, transact, type DbSource } from "./db.ts";
import {
  isLease,
  isTrial,
  leaseKey,
  trialKey,
  type LeaseRow,
  type PairingRole,
} from "./pairing-rows.ts";
import { STORES, type GuardedStoreName, type StoreName } from "./schema.ts";

export type GateFailure = "lease" | "generation" | "expired";

/** The lease or the generation named by a writer is no longer the current one. Nothing was written. */
export class GateClosedError extends Error {
  constructor(readonly reason: GateFailure = "generation") {
    super("pairing_gate_closed");
    this.name = "GateClosedError";
  }
}

/** Why a write needs no pairing lease. */
export type StandaloneReason =
  | "account-creation"
  | "recovery"
  | "revocation"
  | "worker-housekeeping"
  | "test";

type Grant =
  | { kind: "standalone"; reason: StandaloneReason }
  | { kind: "owner"; origin: string; token: string }
  | {
      kind: "generation";
      origin: string;
      token: string;
      role: PairingRole;
      generation: number;
      lapsed: (() => boolean) | undefined;
    };

const SEAL: unique symbol = Symbol("writer");
const grants = new WeakMap<Writer, Grant>();

/** A database handle that may write: it carries who is writing. Reads can use it as a `DbSource`. */
export class Writer implements DbSource {
  constructor(
    seal: typeof SEAL,
    private readonly source: DbSource,
    grant: Grant,
  ) {
    if (seal !== SEAL) throw new TypeError("a Writer is made by the write gateway only");
    grants.set(this, grant);
  }

  db(): Promise<IDBDatabase> {
    return this.source.db();
  }

  get kind(): Grant["kind"] {
    return grantOf(this).kind;
  }

  /** The generation this writer is bound to, if it is a generation writer. */
  get generation(): number | undefined {
    const grant = grantOf(this);
    return grant.kind === "generation" ? grant.generation : undefined;
  }

  /**
   * The same writer, which also stops committing once `lapsed()` is true. The predicate is
   * evaluated inside the write's own transaction, right before the writes. A writer that is not
   * bound to a generation is returned as it is (a cleanup is not cut off by a deadline).
   */
  within(lapsed: () => boolean): Writer {
    const grant = grantOf(this);
    if (grant.kind !== "generation") return this;
    const before = grant.lapsed;
    return new Writer(SEAL, this.source, {
      ...grant,
      lapsed: before === undefined ? lapsed : () => before() || lapsed(),
    });
  }
}

function grantOf(writer: Writer): Grant {
  const grant = grants.get(writer);
  if (grant === undefined) throw new TypeError("not a Writer of the write gateway");
  return grant;
}

/**
 * A writer for a flow that is not a pairing trial. Import it only where the lint allows it
 * (account creation, recovery, revocation, the worker's housekeeping, tests).
 */
export function standaloneWriter(source: DbSource, reason: StandaloneReason): Writer {
  return new Writer(SEAL, source, { kind: "standalone", reason });
}

type ReadView = Pick<IDBObjectStore, "get" | "getAll" | "getAllKeys" | "count">;

/** The transaction as the body of a guarded write sees it: reads freely, writes by name only. */
export class GuardedTx {
  constructor(private readonly tx: IDBTransaction) {}

  read(name: StoreName): ReadView {
    return this.tx.objectStore(name);
  }

  /** Puts a row (insert or replace). */
  write(name: GuardedStoreName, value: unknown, key?: IDBValidKey): void {
    this.tx.objectStore(name).put(value, key);
  }

  /** Adds a row that must not exist yet. */
  insert(name: GuardedStoreName, value: unknown, key?: IDBValidKey): void {
    this.tx.objectStore(name).add(value, key);
  }

  remove(name: GuardedStoreName, key: IDBValidKey | IDBKeyRange): void {
    this.tx.objectStore(name).delete(key);
  }

  /**
   * The same transaction, for the stores of another part of the app that its caller listed along
   * with the guarded ones (the service worker's permission log, deleted together with a share).
   */
  alongside(): IDBTransaction {
    return this.tx;
  }
}

type Body<T> = (w: GuardedTx, done: (value: T) => void, fail: (error: unknown) => void) => void;

/**
 * Inside the transaction `tx`: reads the lease row and the trial row, and runs `proceed` only if
 * the grant still holds. Nothing the grant allows is written before this check has passed.
 */
function verify(
  tx: IDBTransaction,
  grant: Grant,
  fail: (error: unknown) => void,
  proceed: () => void,
): void {
  if (grant.kind === "standalone") {
    proceed();
    return;
  }
  const meta = tx.objectStore(STORES.meta);
  onSuccess(meta.get(leaseKey(grant.origin)), (lease) => {
    if (!isLease(lease) || !lease.held || lease.token !== grant.token) {
      fail(new GateClosedError("lease"));
      return;
    }
    if (grant.kind === "owner") {
      proceed();
      return;
    }
    onSuccess(meta.get(trialKey(grant.origin, grant.role)), (trial) => {
      if (!isTrial(trial) || !trial.open || trial.generation !== grant.generation) {
        fail(new GateClosedError("generation"));
      } else if (grant.lapsed?.() === true) {
        fail(new GateClosedError("expired"));
      } else {
        proceed();
      }
    });
  });
}

/**
 * One readwrite transaction on guarded stores, run only while `writer`'s grant holds. Resolves
 * after the commit with the last value `body` passed to `done`.
 */
export function guardedTransact<T>(
  writer: Writer,
  stores: readonly StoreName[],
  initial: T,
  body: Body<T>,
  signal?: AbortSignal,
): Promise<T> {
  const grant = grantOf(writer);
  const scope = grant.kind === "standalone" ? stores : [...new Set([...stores, STORES.meta])];
  return transactGuarded(
    writer,
    scope,
    initial,
    (tx, done, fail) => {
      verify(tx, grant, fail, () => {
        body(new GuardedTx(tx), done, fail);
      });
    },
    signal,
  );
}

/** `guardedTransact` for a body that returns nothing. */
export async function guardedCommit(
  writer: Writer,
  stores: readonly StoreName[],
  body: (w: GuardedTx, fail: (error: unknown) => void) => void,
  signal?: AbortSignal,
): Promise<void> {
  await guardedTransact<null>(
    writer,
    stores,
    null,
    (w, _done, fail) => {
      body(w, fail);
    },
    signal,
  );
}

/**
 * What one tab holds while it owns the profile's pairing right: the Web Lock's twin inside
 * IndexedDB. It is taken right after the Web Lock, so it is only ever written by the current
 * lock holder; a previous owner that crashed left its row behind, and taking it over simply
 * replaces the row. Its token is what every write of the owner is checked against.
 */
export class PairingLease {
  private constructor(
    private readonly source: DbSource,
    readonly origin: string,
    readonly token: string,
  ) {}

  /** Call only while holding the Web Lock for `origin`. */
  static async acquire(source: DbSource, origin: string): Promise<PairingLease> {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const token = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    await transactGuarded<null>(source, [STORES.meta], null, (tx) => {
      const meta = tx.objectStore(STORES.meta);
      onSuccess(meta.get(leaseKey(origin)), (value) => {
        const epoch = isLease(value) ? value.epoch + 1 : 1;
        const row: LeaseRow = { token, epoch, held: true };
        meta.put(row, leaseKey(origin));
      });
    });
    return new PairingLease(source, origin, token);
  }

  /** The lease alone: before a generation exists, and for the cleanup after it closed. */
  owner(): Writer {
    return new Writer(SEAL, this.source, {
      kind: "owner",
      origin: this.origin,
      token: this.token,
    });
  }

  /** The lease and one generation of one role. */
  generation(role: PairingRole, generation: number): Writer {
    return new Writer(SEAL, this.source, {
      kind: "generation",
      origin: this.origin,
      token: this.token,
      role,
      generation,
      lapsed: undefined,
    });
  }

  /**
   * Whether this lease (and, with `generation`, that generation of `role`) is still current. A
   * read, so a decision made from it can be stale by the time it is used: writes check again
   * inside their own transaction.
   */
  current(role?: PairingRole, generation?: number): Promise<GateFailure | null> {
    return transact<GateFailure | null>(
      this.source,
      [STORES.meta],
      "readonly",
      null,
      (tx, done) => {
        const meta = tx.objectStore(STORES.meta);
        onSuccess(meta.get(leaseKey(this.origin)), (lease) => {
          if (!isLease(lease) || !lease.held || lease.token !== this.token) {
            done("lease");
            return;
          }
          if (role === undefined || generation === undefined) return;
          onSuccess(meta.get(trialKey(this.origin, role)), (trial) => {
            if (!isTrial(trial) || !trial.open || trial.generation !== generation) {
              done("generation");
            }
          });
        });
      },
    );
  }

  /**
   * Gives the pairing right up inside IndexedDB. Everything the owner's writers try after this
   * commits is refused. Do it before releasing the Web Lock.
   */
  async release(): Promise<void> {
    await transactGuarded<null>(this.source, [STORES.meta], null, (tx) => {
      const meta = tx.objectStore(STORES.meta);
      onSuccess(meta.get(leaseKey(this.origin)), (value) => {
        if (isLease(value) && value.token === this.token && value.held) {
          meta.put({ ...value, held: false } satisfies LeaseRow, leaseKey(this.origin));
        }
      });
    });
  }
}

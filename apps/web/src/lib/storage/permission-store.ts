import type { PublishEpoch, SyncHead, SyncKeyWrap } from "@rime/api-types";
import { STORES } from "./schema.ts";
import { transact, type DbSource } from "./db.ts";
import { onSuccess, write } from "./db.ts";
import type { State } from "../sync/state.ts";
import { revoked } from "../sync/failure.ts";
import { hex, invariant } from "../sync/wire.ts";
import type { CurrentRequest, LogRecord } from "../sync/types.ts";
import type { ConfirmedHistory } from "../sync/shared-types.ts";
import type { RecoveryCapsule } from "../sync/recovery-capsule.ts";

export type VerifiedEntry =
  | { kind: "record"; record: LogRecord; tags: string[] }
  | {
      kind: "checkpoint";
      head: SyncHead;
      requests: Map<string, CurrentRequest>;
      approvalRecords?: Map<string, LogRecord>;
    };

export interface LocalLog {
  head: SyncHead;
  epoch: number;
  memberVersion?: number;
  membershipProbe?: { version: number; roster: string; at: number };
  checkpoint?: { candidate: string; head: SyncHead };
  anchor: Uint8Array;
  members: string[] | undefined;
  wrap: SyncKeyWrap | undefined;
  state: State | undefined;
  history?: Map<string, ConfirmedHistory>;
  plaintextVersion?: number;
  entries: Map<number, VerifiedEntry>;
}

export interface Candidate {
  checkpointVersion?: 2 | 3;
  publish: PublishEpoch;
  parts: string[];
  wraps: string[];
}

export interface CandidateLog {
  candidate?: Candidate;
  invalidated?: { candidate: string; reason: "conflict" };
}

export interface PermissionLogScope {
  db: DbSource;
  origin: string;
  accountId: string;
  deviceKey: string;
  signal?: AbortSignal;
}

/** Call after the device's revocation is verified. The tombstone fences other tabs. */
export function forgetPermissionLog(scope: PermissionLogScope): Promise<void> {
  return new LogStore(scope).forget();
}

/** Internal to the service worker's revocation transaction. */
export function forgetPermissionLogIn(
  { origin, accountId, deviceKey }: PermissionLogScope,
  tx: IDBTransaction,
): void {
  const scope = [origin, accountId, deviceKey];
  const store = tx.objectStore(STORES.permissionLog);
  store.delete([...scope, "log"]);
  store.delete([...scope, "rotation"]);
  store.delete([...scope, "recovery"]);
  store.delete([...scope, "auto-sign"]);
  store.put(true, [...scope, "revoked"]);
}

export class LogStore {
  private readonly db: DbSource;
  private readonly scope: string[];
  private readonly partition: PermissionLogScope;
  private readonly signal: AbortSignal | undefined;

  constructor({ db, origin, accountId, deviceKey, signal }: PermissionLogScope) {
    invariant(hex(accountId) && hex(deviceKey));
    this.db = db;
    this.partition = { db, origin, accountId, deviceKey };
    this.signal = signal;
    this.scope = [origin, accountId, deviceKey];
  }

  async forget(): Promise<void> {
    await write(this.db, "permission-log", undefined, (tx) => {
      forgetPermissionLogIn(this.partition, tx);
    });
  }

  assertActive(): Promise<void> {
    return transact(
      this.db,
      [STORES.permissionLog],
      "readonly",
      undefined,
      (tx, _done, fail) => {
        this.ifActive(tx.objectStore(STORES.permissionLog), fail, () => {});
      },
      this.signal,
    );
  }

  private ifActive(store: IDBObjectStore, fail: (error: Error) => void, run: () => void): void {
    onSuccess(store.count([...this.scope, "revoked"]), (count) => {
      if (count === 0) run();
      else fail(revoked);
    });
  }

  read(): Promise<LocalLog | undefined> {
    return this.get<LocalLog>("log");
  }

  readCandidate(): Promise<CandidateLog | undefined> {
    return this.get<CandidateLog>("rotation");
  }

  readRecovery(): Promise<RecoveryCapsule | undefined> {
    return this.get("recovery");
  }

  async stageRecovery(capsule: RecoveryCapsule): Promise<void> {
    const saved = await this.comparePut<RecoveryCapsule>(
      "recovery",
      (current) =>
        current === undefined ||
        (current.kitKey === capsule.kitKey &&
          (current.head.seq < capsule.head.seq ||
            (current.head.seq === capsule.head.seq && current.head.hash === capsule.head.hash))),
      capsule,
    );
    invariant(saved);
  }

  async clearRecovery(): Promise<void> {
    await write(this.db, "recovery-log", undefined, (tx) => {
      tx.objectStore(STORES.permissionLog).delete([...this.scope, "recovery"]);
    });
  }

  save(before: SyncHead | undefined, next: LocalLog): Promise<boolean> {
    return this.comparePut<LocalLog>(
      "log",
      (row) => row?.head.seq === before?.seq && row?.head.hash === before?.hash,
      next,
    );
  }

  saveCandidate(before: CandidateLog | undefined, next: CandidateLog): Promise<boolean> {
    return this.comparePut<CandidateLog>(
      "rotation",
      (row) =>
        row?.candidate?.publish.candidate === before?.candidate?.publish.candidate &&
        row?.invalidated?.candidate === before?.invalidated?.candidate,
      next,
    );
  }

  private get<T>(slot: string): Promise<T | undefined> {
    return transact<T | undefined>(
      this.db,
      [STORES.permissionLog],
      "readonly",
      undefined,
      (tx, done) => {
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- rows are private structured clones written below
        const request: IDBRequest<T | undefined> = tx
          .objectStore(STORES.permissionLog)
          .get([...this.scope, slot]);
        onSuccess(request, done);
      },
      this.signal,
    );
  }

  private comparePut<T>(
    slot: string,
    matches: (value: T | undefined) => boolean,
    value: T,
  ): Promise<boolean> {
    return write(
      this.db,
      slot === "recovery" ? "recovery-log" : "permission-log",
      false,
      (tx, done, fail) => {
        const store = tx.objectStore(STORES.permissionLog);
        const key = [...this.scope, slot];
        this.ifActive(store, fail, () => {
          // oxlint-disable-next-line typescript/no-unsafe-assignment -- rows are private structured clones written below
          const request: IDBRequest<T | undefined> = store.get(key);
          onSuccess(request, (current) => {
            if (!matches(current)) return;
            onSuccess(store.put(value, key), () => {
              done(true);
            });
          });
        });
      },
      this.signal,
    );
  }
}

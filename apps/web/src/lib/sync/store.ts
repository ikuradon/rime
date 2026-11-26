import type { PublishEpoch, SyncHead, SyncKeyWrap } from "@rime/api-types";
import { STORES, transact, type DbSource } from "../storage/index.ts";
import { onSuccess } from "../storage/db.ts";
import type { State } from "./state.ts";
import type { CurrentRequest, LogRecord } from "./types.ts";

export type VerifiedEntry =
  | { kind: "record"; record: LogRecord; tags: string[] }
  | { kind: "checkpoint"; head: SyncHead; requests: Map<string, CurrentRequest> };

export interface LocalLog {
  head: SyncHead;
  epoch: number;
  memberVersion?: number;
  checkpoint?: { candidate: string; head: SyncHead };
  anchor: Uint8Array;
  members: string[] | undefined;
  wrap: SyncKeyWrap | undefined;
  state: State | undefined;
  entries: Map<number, VerifiedEntry>;
}

export interface Candidate {
  publish: PublishEpoch;
  parts: string[];
  wraps: string[];
}

export interface CandidateLog {
  candidate?: Candidate;
  invalidated?: { candidate: string; reason: "conflict" };
}

export class LogStore {
  constructor(
    private readonly db: DbSource,
    private readonly scope: string[],
  ) {}

  read(): Promise<LocalLog | undefined> {
    return this.get<LocalLog>("log");
  }

  readCandidate(): Promise<CandidateLog | undefined> {
    return this.get<CandidateLog>("rotation");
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
    );
  }

  private comparePut<T>(
    slot: string,
    matches: (value: T | undefined) => boolean,
    value: T,
  ): Promise<boolean> {
    return transact(this.db, [STORES.permissionLog], "readwrite", false, (tx, done) => {
      const store = tx.objectStore(STORES.permissionLog);
      const key = [...this.scope, slot];
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- rows are private structured clones written below
      const request: IDBRequest<T | undefined> = store.get(key);
      onSuccess(request, (current) => {
        if (!matches(current)) return;
        onSuccess(store.put(value, key), () => {
          done(true);
        });
      });
    });
  }
}

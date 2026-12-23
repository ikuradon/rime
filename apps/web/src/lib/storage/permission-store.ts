// oxlint-disable import/max-dependencies -- the log store verifies storage scope alongside its typed entries
import type { PublishEpoch, SyncHead, SyncKeyWrap } from "@rime/api-types";
import { STORES } from "./schema.ts";
import {
  currentStores,
  observeCurrentDevice,
  sameCurrentDevice,
  type CurrentDeviceRef,
} from "./current-device.ts";
import { transact, type DbSource } from "./db.ts";
import { onSuccess, write } from "./db.ts";
import type { State } from "../sync/state.ts";
import { revoked } from "../sync/failure.ts";
import { hex, invariant } from "../sync/wire.ts";
import type { CurrentRequest, LogRecord } from "../sync/types.ts";
import type { ConfirmedHistory } from "../sync/shared-types.ts";
import type { RecoveryCapsule } from "../sync/recovery-capsule.ts";
import { writerState } from "./writer-source.ts";
import { jobSignal, sameJob, type JobWriter } from "./job-writer.ts";

/**
 * 検証した位置の記録。`parent` は、この位置を検証したときの直前の検証済みの head（チェックポイントでは base）。
 * 持たない entry（この項目を足す前に読んだもの）は、厳密な後続の照合に使わない。
 */
export type VerifiedEntry =
  | { kind: "record"; record: LogRecord; tags: string[]; parent?: SyncHead }
  | {
      kind: "checkpoint";
      head: SyncHead;
      requests: Map<string, CurrentRequest>;
      approvalRecords?: Map<string, LogRecord>;
      parent?: SyncHead;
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
  /**
   * この行が R-c で越えた最新の公開済みの復旧の H+1（位置と hash）。復旧版の H+1 は署名済みの grant（復旧 ID と世代）を
   * 公開部で確定するので、この端末が確かめた最新の復旧の ID として、設定の写しに束縛する（docs/i6-log-repair.md の
   * 「権限と一回性」）。復旧を越えていない行には無い（今の形のまま）。
   */
  repair?: SyncHead;
  /**
   * `repair` の位置（H+1）のアンカー。`repair` を置くところで必ず一緒に置き、アンカーの head は常に `repair` と同じ。
   * 復旧の後にこの端末が新しい端末やキットへ渡す起点にする（受け手は X の世代の鍵を持たないので、P 以前のアンカーからは
   * H+1 を越えられない。docs/i6-log-repair.md の「新しい端末とキットに渡すアンカー」）。この項目を足す前に復旧を越えた行には
   * 無い（その行からは渡さない）。
   */
  repairAnchor?: Uint8Array;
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
  current?: CurrentDeviceRef;
  jobWriter?: JobWriter;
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
  private observed: Promise<CurrentDeviceRef | undefined> | undefined;
  private readonly jobWriter: JobWriter | undefined;

  constructor({
    db,
    origin,
    accountId,
    deviceKey,
    signal,
    current,
    jobWriter,
  }: PermissionLogScope) {
    invariant(hex(accountId) && hex(deviceKey));
    this.db = db;
    this.partition = { db, origin, accountId, deviceKey };
    this.signal = jobWriter === undefined ? signal : jobSignal(jobWriter, signal);
    this.jobWriter = jobWriter;
    this.scope = [origin, accountId, deviceKey];
    if (current !== undefined) {
      invariant(
        current.origin === origin && current.account === accountId && current.key === deviceKey,
      );
      this.observed = Promise.resolve(current);
    }
  }

  async assertActive(): Promise<void> {
    const ref = await this.reference();
    const active = await transact<boolean>(
      this.db,
      [...currentStores, STORES.permissionLog],
      "readonly",
      false,
      (tx, done, fail) => {
        this.ifActive(tx, ref, fail, () => {
          done(true);
        });
      },
      this.signal,
    );
    if (!active) throw revoked;
  }

  private reference(): Promise<CurrentDeviceRef | undefined> | undefined {
    if (writerState(this.db) !== undefined) return undefined;
    const { origin, deviceKey: key, accountId: account } = this.partition;
    return (this.observed ??= observeCurrentDevice(this.db, origin, { key, account }, this.signal));
  }

  private ifActive(
    tx: IDBTransaction,
    ref: CurrentDeviceRef | undefined,
    fail: (error: Error) => void,
    run: () => void,
  ): void {
    const store = tx.objectStore(STORES.permissionLog);
    const check = (): void => {
      onSuccess(store.count([...this.scope, "revoked"]), (count) => {
        if (count === 0) run();
        else fail(revoked);
      });
    };
    if (ref === undefined) {
      if (writerState(this.db) === undefined) fail(revoked);
      else check();
    } else
      sameCurrentDevice(tx, this.db, ref, () => {
        if (this.jobWriter === undefined) check();
        else sameJob(tx, this.jobWriter, ref, undefined, check);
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

  async clearRecovery(expected: RecoveryCapsule): Promise<void> {
    await write(this.db, "recovery-log", undefined, (tx) => {
      const store = tx.objectStore(STORES.permissionLog);
      const key = [...this.scope, "recovery"];
      // oxlint-disable-next-line typescript/no-unsafe-assignment -- private recovery row format
      const request: IDBRequest<RecoveryCapsule | undefined> = store.get(key);
      onSuccess(request, (row) => {
        if (
          row?.kitKey === expected.kitKey &&
          row.head.seq === expected.head.seq &&
          row.head.hash === expected.head.hash
        )
          store.delete(key);
      });
    });
  }

  save(before: SyncHead | undefined, next: LocalLog): Promise<boolean> {
    const at = (head: SyncHead | undefined) => (row: LocalLog | undefined) =>
      row?.head.seq === head?.seq && row?.head.hash === head?.hash;
    return this.comparePut<LocalLog>("log", at(before), next, at(next.head));
  }

  saveCandidate(before: CandidateLog | undefined, next: CandidateLog): Promise<boolean> {
    const same = (value: CandidateLog | undefined) => (row: CandidateLog | undefined) =>
      JSON.stringify(row) === JSON.stringify(value);
    return this.comparePut<CandidateLog>("rotation", same(before), next, same(next));
  }

  private async get<T>(slot: string): Promise<T | undefined> {
    const ref = await this.reference();
    const result = await transact<{ value: T | undefined } | null>(
      this.db,
      [...currentStores, STORES.permissionLog],
      "readonly",
      null,
      (tx, done, fail) => {
        this.ifActive(tx, ref, fail, () => {
          // oxlint-disable-next-line typescript/no-unsafe-assignment -- rows are private structured clones written below
          const request: IDBRequest<T | undefined> = tx
            .objectStore(STORES.permissionLog)
            .get([...this.scope, slot]);
          onSuccess(request, (value) => {
            done({ value });
          });
        });
      },
      this.signal,
    );
    if (result === null) throw revoked;
    return result.value;
  }

  /** `stored`: whether a row is `value` itself, for a run that follows one with an unknown end (`runTransaction`). */
  private async comparePut<T>(
    slot: string,
    matches: (value: T | undefined) => boolean,
    value: T,
    stored: (value: T | undefined) => boolean = matches,
  ): Promise<boolean> {
    const ref = await this.reference();
    let tried = false;
    const saved = await write(
      this.db,
      slot === "recovery" ? "recovery-log" : "permission-log",
      null as boolean | null,
      (tx, done, fail) => {
        const store = tx.objectStore(STORES.permissionLog);
        const key = [...this.scope, slot];
        this.ifActive(tx, ref, fail, () => {
          // oxlint-disable-next-line typescript/no-unsafe-assignment -- rows are private structured clones written below
          const request: IDBRequest<T | undefined> = store.get(key);
          onSuccess(request, (current) => {
            if (!matches(current)) {
              done(tried && stored(current));
              return;
            }
            tried = true;
            onSuccess(store.put(value, key), () => {
              done(true);
            });
          });
        });
      },
      this.signal,
    );
    if (saved === null) throw revoked;
    return saved;
  }
}

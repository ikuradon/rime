// oxlint-disable eslint/max-lines -- Replacement observations, terminal intents and expiry each use their own transaction.
import { STORES } from "./schema.ts";
import { commit, onSuccess, transact, write, type DbSource } from "./db.ts";
import { isRecord } from "../api/error.ts";
import { observeCurrentDevice, sameActiveDevice, type CurrentDeviceRef } from "./current-device.ts";
import type { Connection } from "./connection.ts";

const store = STORES.approvalMailbox;
const replacement = "approval-notification-replacement";
const cleanup = "job-notification-cleanup";
const approvalShown = "job-notification-approval";
const pushPrefix = "push-notification-owner";
const overlapPrefix = "job-notification-overlap";
const visiblePrefix = "push-notification-visible";
const keepMs = 48 * 60 * 60 * 1000;

export interface PresentedNotice {
  id: string;
  push?: string | undefined;
  request?: string | undefined;
  slot: "T" | "U" | "legacy";
}

export interface NoticeOverlap {
  code: "notice-overlap" | "notice-legacy-overlap";
  instances: readonly PresentedNotice[];
  start: number;
  end?: number;
}

interface Job {
  account: string;
  job: string;
}

interface ApprovalReplacement {
  original: string;
  instance: string;
  previous?: string;
  needsRestore?: true;
  fence: number;
  expiresAt: number;
  device?: string;
  revision?: number;
}

declare const observation: unique symbol;
interface ReplacementObservation {
  readonly [observation]: true;
}

interface ReplacementSnapshot extends Job {
  current: CurrentDeviceRef;
  approval: unknown;
  previous: unknown;
  cleanup: unknown;
}

function readReplacement(
  mailbox: IDBObjectStore,
  ids: Job,
  current: CurrentDeviceRef,
  visit: (observed: ReplacementSnapshot) => void,
): void {
  const { account, job } = ids;
  onSuccess<unknown>(mailbox.get(["shared", account, current.key, job]), (approval) => {
    onSuccess<unknown>(mailbox.get([replacement, account, job]), (previous) => {
      onSuccess<unknown>(mailbox.get([cleanup, account, job]), (entry) => {
        visit({ account, job, current, approval, previous, cleanup: entry });
      });
    });
  });
}

function matchesReplacement(
  observed: ReplacementSnapshot,
  entry: Pick<ApprovalReplacement, "original" | "fence" | "previous">,
  now: number,
): boolean {
  const { current, approval, previous, cleanup: intent } = observed;
  if (
    intent !== undefined ||
    !isRecord(approval) ||
    approval["job"] !== observed.job ||
    approval["account"] !== observed.account ||
    approval["device"] !== current.key ||
    approval["phase"] !== "ready" ||
    approval["origin"] !== current.origin ||
    approval["revision"] !== current.revision ||
    approval["fence"] !== entry.fence ||
    approval["notificationInstance"] !== entry.original ||
    typeof approval["deadline"] !== "number" ||
    approval["deadline"] <= now
  )
    return false;
  if (entry.previous === undefined) return true;
  return (
    isReplacement(previous) &&
    previous.device === current.key &&
    previous.revision === current.revision &&
    previous.fence === entry.fence &&
    previous.original === entry.original &&
    (previous.instance === entry.previous || previous.previous === entry.previous)
  );
}

export interface CleanupIntent extends Job {
  id: string;
  through: number;
  fence?: number;
  expiresAt: number;
  device?: string;
  revision?: number;
}

function isReplacement(value: unknown): value is ApprovalReplacement {
  return (
    isRecord(value) &&
    typeof value["original"] === "string" &&
    typeof value["instance"] === "string" &&
    (value["previous"] === undefined || typeof value["previous"] === "string") &&
    typeof value["fence"] === "number" &&
    typeof value["expiresAt"] === "number"
  );
}

function isCleanup(value: unknown): value is CleanupIntent {
  return (
    isRecord(value) &&
    typeof value["account"] === "string" &&
    typeof value["job"] === "string" &&
    typeof value["id"] === "string" &&
    typeof value["through"] === "number" &&
    (value["fence"] === undefined || typeof value["fence"] === "number") &&
    typeof value["expiresAt"] === "number"
  );
}

export function recordCleanup(
  tx: IDBTransaction,
  { account, job }: Job,
  fence?: number,
  ref?: CurrentDeviceRef,
): void {
  const through = Date.now();
  const intent: CleanupIntent = {
    account,
    job,
    id: crypto.randomUUID(),
    through,
    ...(fence === undefined ? {} : { fence }),
    ...(ref === undefined ? {} : { device: ref.key, revision: ref.revision }),
    expiresAt: through + keepMs,
  };
  const mailbox = tx.objectStore(store);
  mailbox.put(intent, [cleanup, account, job]);
  const entryKey = [replacement, account, job];
  onSuccess<unknown>(mailbox.get(entryKey), (entry) => {
    if (
      !isReplacement(entry) ||
      entry.device === undefined ||
      ref === undefined ||
      entry.device === ref.key
    )
      mailbox.delete(entryKey);
  });
}

export function clearNotificationMailboxIn(
  tx: IDBTransaction,
  account: string,
  device: string,
): void {
  const mailbox = tx.objectStore(store);
  for (const prefix of [
    replacement,
    cleanup,
    approvalShown,
    pushPrefix,
    overlapPrefix,
    visiblePrefix,
  ]) {
    onSuccess(
      mailbox.openCursor(IDBKeyRange.bound([prefix, account], [prefix, account, []])),
      (cursor) => {
        if (cursor === null) return;
        const entry: unknown = cursor.value;
        if (!isRecord(entry) || entry["device"] === undefined || entry["device"] === device)
          cursor.delete();
        cursor.continue();
      },
    );
  }
}

export class NotificationMailbox {
  private readonly observed = new WeakMap<ReplacementObservation, ReplacementSnapshot>();

  constructor(private readonly db: DbSource) {}

  replacementFor(
    { account, job }: Job,
    signal?: AbortSignal,
  ): Promise<ApprovalReplacement | undefined> {
    return transact<ApprovalReplacement | undefined>(
      this.db,
      [store],
      "readonly",
      undefined,
      (tx, done) => {
        onSuccess<unknown>(tx.objectStore(store).get([replacement, account, job]), (entry) => {
          done(isReplacement(entry) && entry.expiresAt > Date.now() ? entry : undefined);
        });
      },
      signal,
    );
  }

  async observeReplacement(
    ids: Job,
    origin: string,
    signal: AbortSignal,
  ): Promise<ReplacementObservation | undefined> {
    const current = await observeCurrentDevice(this.db, origin, { account: ids.account }, signal);
    if (current === undefined) return undefined;
    return transact<ReplacementObservation | undefined>(
      this.db,
      [store],
      "readonly",
      undefined,
      (tx, done) => {
        readReplacement(tx.objectStore(store), ids, current, (observed) => {
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only storage issues observation tokens.
          const token = Object.freeze({}) as ReplacementObservation;
          this.observed.set(token, observed);
          done(token);
        });
      },
      signal,
    );
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- The same transaction compares all observed rows before writing the replacement.
  replace(
    { account, job }: Job,
    entry: Pick<ApprovalReplacement, "original" | "instance" | "previous" | "fence">,
    signal: AbortSignal,
    observationToken: ReplacementObservation,
    now = () => Date.now() / 1000,
  ): Promise<boolean> {
    const observed = this.observed.get(observationToken);
    this.observed.delete(observationToken);
    if (
      observed === undefined ||
      observed.account !== account ||
      observed.job !== job ||
      !matchesReplacement(observed, entry, now())
    )
      return Promise.resolve(false);
    return write(
      this.db,
      "approval-with-revocation-check",
      false,
      (tx, done) => {
        const mailbox = tx.objectStore(store);
        const { current } = observed;
        sameActiveDevice(tx, this.db, current, () => {
          readReplacement(mailbox, { account, job }, current, (actual) => {
            if (
              JSON.stringify(actual) !== JSON.stringify(observed) ||
              !matchesReplacement(actual, entry, now())
            )
              return;
            const { original, instance, previous, fence } = entry;
            mailbox.put(
              {
                original,
                instance,
                ...(previous === undefined ? {} : { previous }),
                fence,
                device: current.key,
                revision: current.revision,
                expiresAt: Date.now() + keepMs,
              },
              [replacement, account, job],
            );
            done(true);
          });
        });
      },
      signal,
    );
  }

  restoreReplacement({ account, job }: Job, instance: string, signal: AbortSignal): Promise<void> {
    return commit(
      this.db,
      "approval",
      (tx) => {
        const mailbox = tx.objectStore(store);
        const key = [replacement, account, job];
        onSuccess<unknown>(mailbox.get(key), (entry) => {
          if (isReplacement(entry) && entry.instance === instance)
            mailbox.put({ ...entry, needsRestore: true }, key);
        });
      },
      signal,
    );
  }

  recordApproval({ account, job }: Job, instance: string, at: number, signal: AbortSignal) {
    return this.put(
      [approvalShown, account, job, instance],
      { at, expiresAt: at + keepMs },
      signal,
    );
  }

  async approvalShownAt(
    { account, job }: Job,
    instance: string | undefined,
    signal: AbortSignal,
  ): Promise<number | undefined> {
    const value =
      instance === undefined
        ? undefined
        : await this.read([approvalShown, account, job, instance], signal);
    return isRecord(value) && typeof value["at"] === "number" ? value["at"] : undefined;
  }

  recordPush({ account, job }: Job, attempt: string, deadline: number) {
    return this.put([pushPrefix, account, attempt], {
      job,
      deadline,
      expiresAt: deadline + keepMs,
    });
  }

  async pushDeadline({ account, job }: Job, attempt: string) {
    const value = await this.read([pushPrefix, account, attempt]);
    return isRecord(value) && value["job"] === job && typeof value["deadline"] === "number"
      ? value["deadline"]
      : undefined;
  }

  observeOverlap(
    { account, job }: Job,
    at: number,
    observe: (active: NoticeOverlap | undefined) => {
      active: NoticeOverlap | undefined;
      records: readonly NoticeOverlap[];
    },
  ): Promise<readonly NoticeOverlap[]> {
    return write<readonly NoticeOverlap[]>(this.db, "approval", [], (tx, done) => {
      const mailbox = tx.objectStore(store);
      const key = [overlapPrefix, account, job];
      onSuccess<unknown>(mailbox.get(key), (raw) => {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- this store key is only written below
        const entry = raw as { at: number; active?: NoticeOverlap } | undefined;
        if (entry !== undefined && entry.at > at) return;
        const result = observe(entry?.active);
        if (entry !== undefined || result.active !== undefined)
          mailbox.put({ account, job, at, active: result.active, expiresAt: at + keepMs }, key);
        done(result.records);
      });
    });
  }

  overlapJobs(): Promise<Job[]> {
    return transact<Job[]>(this.db, [store], "readonly", [], (tx, done) => {
      onSuccess<unknown[]>(
        tx.objectStore(store).getAll(IDBKeyRange.bound([overlapPrefix], [overlapPrefix, []])),
        (values) => {
          done(
            values.flatMap((value) =>
              isRecord(value) &&
              value["active"] !== undefined &&
              typeof value["account"] === "string" &&
              typeof value["job"] === "string"
                ? [{ account: value["account"], job: value["job"] }]
                : [],
            ),
          );
        },
      );
    });
  }

  firstVisibility({ account }: Job, instance: string): Promise<boolean> {
    return write(this.db, "approval", false, (tx, done) => {
      const mailbox = tx.objectStore(store);
      const key = [visiblePrefix, account, instance];
      onSuccess<unknown>(mailbox.get(key), (old) => {
        if (old !== undefined) return;
        mailbox.put({ expiresAt: Date.now() + keepMs }, key);
        done(true);
      });
    });
  }

  private read(key: string[], signal?: AbortSignal) {
    return transact<unknown>(
      this.db,
      [store],
      "readonly",
      undefined,
      (tx, done) => {
        onSuccess<unknown>(tx.objectStore(store).get(key), done);
      },
      signal,
    );
  }

  private put(
    key: string[],
    value: { expiresAt: number; at?: number; job?: string; deadline?: number },
    signal?: AbortSignal,
  ) {
    return commit(
      this.db,
      "approval",
      (tx) => {
        tx.objectStore(store).put(value, key);
      },
      signal,
    );
  }

  forgetReplacement({ account, job }: Job, instance: string, signal?: AbortSignal): Promise<void> {
    return this.remove([replacement, account, job], "instance", instance, signal);
  }

  cleanups(): Promise<CleanupIntent[]> {
    return transact<CleanupIntent[]>(this.db, [store], "readonly", [], (tx, done) => {
      onSuccess<unknown[]>(
        tx.objectStore(store).getAll(IDBKeyRange.bound([cleanup], [cleanup, []])),
        (values) => {
          done(values.filter((value) => isCleanup(value)));
        },
      );
    });
  }

  finishCleanup({ account, job, id }: CleanupIntent): Promise<void> {
    return this.remove([cleanup, account, job], "id", id);
  }

  private remove(
    key: string[],
    field: "id" | "instance",
    id: string,
    signal?: AbortSignal,
  ): Promise<void> {
    return commit(
      this.db,
      "approval",
      (tx) => {
        const mailbox = tx.objectStore(store);
        onSuccess<unknown>(mailbox.get(key), (entry) => {
          if (isRecord(entry) && entry[field] === id) mailbox.delete(key);
        });
      },
      signal,
    );
  }
}

export interface NotificationSettings {
  details: boolean;
  automatic: boolean;
}

const settingsKey = "notification_settings";

function readSettings(value: unknown): NotificationSettings {
  return {
    details: !isRecord(value) || value["details"] !== false,
    automatic: isRecord(value) && value["automatic"] === true,
  };
}

export function notificationSettings(
  db: DbSource,
  signal: AbortSignal,
): Promise<NotificationSettings> {
  return transact(
    db,
    [STORES.meta],
    "readonly",
    readSettings(null),
    (tx, done) => {
      onSuccess<unknown>(tx.objectStore(STORES.meta).get(settingsKey), (value) => {
        done(readSettings(value));
      });
    },
    signal,
  );
}

/** Merge only the changed switch. For the same switch the last committed write wins. */
export function saveNotificationSetting(
  db: Connection,
  current: CurrentDeviceRef,
  setting: keyof NotificationSettings,
  enabled: boolean,
  signal?: AbortSignal,
): Promise<NotificationSettings | undefined> {
  return write<NotificationSettings | undefined>(
    db,
    "notification-settings",
    undefined,
    (tx, done) => {
      sameActiveDevice(tx, db, current, () => {
        const meta = tx.objectStore(STORES.meta);
        onSuccess<unknown>(meta.get(settingsKey), (value) => {
          const settings = { ...readSettings(value), [setting]: enabled };
          meta.put(settings, settingsKey);
          done(settings);
        });
      });
    },
    signal,
  );
}

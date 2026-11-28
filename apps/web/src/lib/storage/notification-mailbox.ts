import { STORES } from "./schema.ts";
import { transact, type DbSource } from "./db.ts";
import { commit, onSuccess } from "./db.ts";
import { isRecord } from "../api/error.ts";

const store = STORES.approvalMailbox;
const replacement = "approval-notification-replacement";
const cleanup = "job-notification-cleanup";
const keepMs = 48 * 60 * 60 * 1000;

interface Job {
  account: string;
  job: string;
}

interface ApprovalReplacement {
  original: string;
  instance: string;
  previous?: string;
  fence: number;
  expiresAt: number;
}

export interface CleanupIntent extends Job {
  id: string;
  through: number;
  fence?: number;
  expiresAt: number;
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

export function recordCleanup(tx: IDBTransaction, { account, job }: Job, fence?: number): void {
  const through = Date.now();
  const intent: CleanupIntent = {
    account,
    job,
    id: crypto.randomUUID(),
    through,
    ...(fence === undefined ? {} : { fence }),
    expiresAt: through + keepMs,
  };
  const mailbox = tx.objectStore(store);
  mailbox.put(intent, [cleanup, account, job]);
  mailbox.delete([replacement, account, job]);
}

export function clearNotificationMailboxIn(tx: IDBTransaction, account: string): void {
  const mailbox = tx.objectStore(store);
  mailbox.delete(IDBKeyRange.bound([replacement, account], [replacement, account, []]));
  mailbox.delete(IDBKeyRange.bound([cleanup, account], [cleanup, account, []]));
}

export class NotificationMailbox {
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

  replace(
    { account, job }: Job,
    entry: Omit<ApprovalReplacement, "expiresAt">,
    signal?: AbortSignal,
  ): Promise<void> {
    return commit(
      this.db,
      "approval",
      (tx) => {
        tx.objectStore(store).put({ ...entry, expiresAt: Date.now() + keepMs }, [
          replacement,
          account,
          job,
        ]);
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

export function notificationSettings(db: DbSource, signal: AbortSignal) {
  return transact(
    db,
    [STORES.meta],
    "readonly",
    { details: true, automatic: false },
    (tx, done) => {
      onSuccess<unknown>(tx.objectStore(STORES.meta).get("notification_settings"), (data) => {
        if (isRecord(data))
          done({ details: data["details"] !== false, automatic: data["automatic"] === true });
      });
    },
    signal,
  );
}

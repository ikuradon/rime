// oxlint-disable eslint/max-lines -- the legacy mailbox owns its ticket, attempt and job lifetime
import { commit, onSuccess, transact, write, type DbSource } from "./db.ts";
import { STORES } from "./schema.ts";
import { currentStores, observeCurrentDevice, sameActiveDevice } from "./current-device.ts";
import { fenceJob, jobDevice, jobSignal, sameJob, type JobWriter } from "./job-writer.ts";
import { recoveryOrigins } from "../account/recovery-origin.ts";
import { apiEndpoint } from "../api/api-origin.ts";
import {
  parseApproval,
  parseApprovalMessage,
  type ApprovalMessage,
} from "../ui/confirm-contract.ts";

import type { SavedApproval } from "../ui/confirm-types.ts";

export type ApprovalIds = { accountId: string; jobId: string };
type Pending = Extract<ApprovalMessage, { type: "approval.pending" }>;
type Decision = Extract<ApprovalMessage, { type: "approval.decide" }>;
type Reply = NonNullable<ReturnType<typeof parseApprovalMessage>>;

interface Mail {
  expiresAt: number;
  requested: number;
  answered: number;
  reply?: Reply;
  decision?: Decision;
  acceptedPending?: Pending;
  device?: string;
  revision?: number;
}

function fromStore(value: unknown): Mail | undefined {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- private store row schema
  return value as Mail | undefined;
}

// Retention exceeds the 120-second job lifetime. Wall-clock time is used
// only for garbage collection. The caller checks deadlines on the server clock.
const KEEP_MS = 5 * 60_000;
const storeName = STORES.approvalMailbox;
export const MAILBOX_IO_MS = 2000;
const timeout = () => AbortSignal.timeout(MAILBOX_IO_MS);
declare const RIME_WEB_ORIGIN: string;

/** 保存の見出しは API の origin（画面と SW の runtime と同じ値）。 */
function mailboxOrigin(): string {
  const web = typeof RIME_WEB_ORIGIN === "string" ? RIME_WEB_ORIGIN : recoveryOrigins().webOrigin;
  return apiEndpoint(globalThis.location?.origin ?? web, web).origin;
}

export function clearLegacyMailboxIn(tx: IDBTransaction, account: string, device: string): void {
  const mailbox = tx.objectStore(storeName);
  const rows = mailbox.openCursor(IDBKeyRange.bound([account], [account, []]));
  onSuccess(rows, function sweep(cursor) {
    if (cursor === null) return;
    const stored: unknown = cursor.value;
    const row = fromStore(stored);
    if (row?.device === undefined || row.device === device) cursor.delete();
    cursor.continue();
  });
}

// AbortSignal.any is unavailable in the older Safari versions that support Web Push.
async function within<T>(
  owner: AbortSignal | undefined,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (owner === undefined) return operation(timeout());
  owner.throwIfAborted();
  const control = new AbortController();
  const abort = (): void => {
    control.abort(owner.reason);
  };
  owner.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(() => {
    control.abort(new DOMException("mailbox timed out", "TimeoutError"));
  }, MAILBOX_IO_MS);
  try {
    return await operation(control.signal);
  } finally {
    clearTimeout(timer);
    owner.removeEventListener("abort", abort);
  }
}

export class ApprovalMailbox {
  constructor(
    private readonly db: DbSource,
    private readonly origin = mailboxOrigin(),
  ) {}

  async bindJob(writer: JobWriter, account: string, signal: AbortSignal): Promise<boolean> {
    const ref = await observeCurrentDevice(this.db, this.origin, { account }, signal);
    return ref !== undefined && (await fenceJob(this.db, writer, ref, signal));
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- Current device, job and mailbox row are checked in one write.
  private async update<T>(
    ids: ApprovalIds,
    initial: T,
    change: (mail: Mail, save: () => void) => T,
    signal = timeout(),
    writer?: JobWriter,
  ): Promise<T> {
    const key = [ids.accountId, ids.jobId];
    const ref =
      writer === undefined
        ? await observeCurrentDevice(this.db, this.origin, { account: ids.accountId }, signal)
        : jobDevice(writer);
    if (ref === undefined || ref.account !== ids.accountId) return initial;
    return write(
      this.db,
      "approval-with-revocation-check",
      initial,
      (tx, done) => {
        const perform = () => {
          const store = tx.objectStore(storeName);
          const now = Date.now();
          onSuccess<unknown>(store.get(key), (stored) => {
            const value = fromStore(stored);
            const mail =
              value !== undefined &&
              value.device === ref.key &&
              value.revision === ref.revision &&
              value.expiresAt > now
                ? value
                : {
                    requested: 0,
                    answered: 0,
                    expiresAt: now + KEEP_MS,
                    device: ref.key,
                    revision: ref.revision,
                  };
            done(
              change(mail, () => {
                store.put(mail, key);
              }),
            );
          });
        };
        sameActiveDevice(tx, this.db, ref, () => {
          if (writer === undefined) perform();
          else sameJob(tx, writer, ref, ids.jobId, perform);
        });
      },
      writer === undefined ? signal : jobSignal(writer, signal),
    );
  }

  async get(ids: ApprovalIds): Promise<number> {
    const signal = timeout();
    await this.prune(signal);
    return this.update(
      ids,
      0,
      (mail, save) => {
        mail.requested += 1;
        save();
        return mail.requested;
      },
      signal,
    );
  }

  read(ids: ApprovalIds, ticket: number): Promise<Reply | null> {
    return this.readCurrent(ids, (mail) => {
      const reply = parseApprovalMessage(mail.reply, ids);
      return reply?.type === "approval.pending" && (mail.answered < ticket || mail.decision)
        ? null
        : reply;
    });
  }

  readForPage(ids: ApprovalIds, ticket: number | undefined): Promise<Reply | SavedApproval | null> {
    return this.readCurrent(ids, (mail) => {
      const reply = parseApprovalMessage(mail.reply, ids);
      if (reply?.type === "approval.pending") {
        const saved = mail.decision;
        if (saved === undefined)
          return ticket !== undefined && mail.answered >= ticket ? reply : null;
        return saved.type === "approval.decide" &&
          saved.accountId === ids.accountId &&
          saved.jobId === ids.jobId &&
          saved.attempt === reply.attempt &&
          parseApproval(saved.approval) !== null
          ? { phase: "submitted", request: reply.request, attempt: reply.attempt }
          : null;
      }
      if (reply?.type === "approval.accepted") {
        const pending = parseApprovalMessage(mail.acceptedPending, ids);
        return {
          phase: "accepted",
          attempt: reply.attempt,
          ...(pending?.type === "approval.pending" &&
            pending.attempt === reply.attempt && { request: pending.request }),
        };
      }
      return reply;
    });
  }

  private async readCurrent<T>(
    ids: ApprovalIds,
    select: (mail: Mail) => T | null,
  ): Promise<T | null> {
    const signal = timeout();
    const ref = await observeCurrentDevice(
      this.db,
      this.origin,
      { account: ids.accountId },
      signal,
    );
    if (ref === undefined) return null;
    return transact<T | null>(
      this.db,
      [...currentStores, storeName, STORES.permissionLog],
      "readonly",
      null,
      (tx, done) => {
        sameActiveDevice(tx, this.db, ref, () => {
          onSuccess<unknown>(
            tx.objectStore(storeName).get([ids.accountId, ids.jobId]),
            (stored) => {
              const mail = fromStore(stored);
              if (
                mail === undefined ||
                mail.device !== ref.key ||
                mail.revision !== ref.revision ||
                mail.expiresAt <= Date.now()
              )
                return;
              done(select(mail));
            },
          );
        });
      },
      signal,
    );
  }

  async publish(message: Pending, owner?: AbortSignal, writer?: JobWriter): Promise<void> {
    if (writer === undefined) return;
    const { request } = message;
    const reply = parseApprovalMessage(message, request);
    if (reply === null) throw new Error("invalid approval pending");
    await within(owner, async (signal) => {
      await this.prune(signal);
      await this.update(
        request,
        undefined,
        (mail, save) => {
          // t544: a run that follows one with an unknown end may find a decision on this very ask. It stands.
          if (JSON.stringify(mail.reply) !== JSON.stringify(reply)) delete mail.decision;
          mail.expiresAt = Date.now() + KEEP_MS;
          mail.reply = reply;
          mail.answered = mail.requested;
          delete mail.acceptedPending;
          save();
        },
        signal,
        writer,
      );
    });
  }

  /** Only the worker holding this attempt calls this, during its ask wait. */
  take(
    ids: ApprovalIds,
    attempt: string,
    owner?: AbortSignal,
    writer?: JobWriter,
  ): Promise<Decision | null> {
    if (writer === undefined) return Promise.resolve(null);
    return within(owner, (signal) =>
      this.update<Decision | null>(
        ids,
        null,
        (mail, save) => {
          if (mail.reply?.type !== "approval.pending" || mail.reply.attempt !== attempt)
            return null;
          if (mail.answered !== mail.requested) {
            mail.answered = mail.requested;
            save();
          }
          return mail.decision ?? null;
        },
        signal,
        writer,
      ),
    );
  }

  async decide(message: Decision): Promise<void> {
    const { accountId, jobId, attempt } = message;
    const approval = parseApproval(message.approval);
    if (approval === null) return;
    await this.update(message, undefined, (mail, save) => {
      if (
        mail.reply?.type !== "approval.pending" ||
        mail.reply.attempt !== attempt ||
        mail.decision
      )
        return;
      mail.decision = { type: "approval.decide", accountId, jobId, attempt, approval };
      save();
    });
  }

  async end(
    reply: Exclude<Reply, Pending>,
    attempt: string,
    owner?: AbortSignal,
    writer?: JobWriter,
  ): Promise<void> {
    if (writer === undefined) return;
    await within(owner, (signal) =>
      this.update(
        reply,
        undefined,
        (mail, save) => {
          // An automatic job with no waiting page needs no mailbox entry.
          if (mail.requested === 0 && mail.reply === undefined) return;
          if (mail.reply && "attempt" in mail.reply && mail.reply.attempt !== attempt) return;
          if (
            reply.type !== "approval.closed" &&
            (mail.reply === undefined ||
              !("attempt" in mail.reply) ||
              mail.reply.attempt !== attempt)
          )
            return;
          if (reply.type !== "approval.accepted") delete mail.acceptedPending;
          else if (mail.reply?.type === "approval.pending") mail.acceptedPending = mail.reply;
          mail.reply = reply;
          delete mail.decision;
          save();
        },
        signal,
        writer,
      ),
    );
  }

  private prune(signal: AbortSignal): Promise<void> {
    return commit(
      this.db,
      "approval",
      (tx) => {
        const store = tx.objectStore(storeName);
        onSuccess(
          store.index("expires").openKeyCursor(IDBKeyRange.upperBound(Date.now())),
          (cursor) => {
            if (cursor === null) return;
            store.delete(cursor.primaryKey);
            cursor.continue();
          },
        );
      },
      signal,
    );
  }
}

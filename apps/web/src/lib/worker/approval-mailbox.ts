import { commit, onSuccess, transact, type DbSource } from "../storage/db.ts";
import { STORES } from "../storage/schema.ts";
import {
  parseApproval,
  parseApprovalMessage,
  type ApprovalMessage,
} from "../ui/confirm-contract.ts";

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
}

function fromStore(value: unknown): Mail | undefined {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- private store row schema
  return value as Mail | undefined;
}

// Wall-clock time is used only for local garbage collection. Job and ask
// deadlines are checked against the server-adjusted clock by their callers.
const KEEP_MS = 5 * 60_000;
const storeName = STORES.approvalMailbox;
const timeout = () => AbortSignal.timeout(2000);

export class ApprovalMailbox {
  constructor(private readonly db: DbSource) {}

  private update<T>(
    ids: ApprovalIds,
    initial: T,
    change: (mail: Mail, save: () => void) => T,
    signal = timeout(),
  ): Promise<T> {
    const key = [ids.accountId, ids.jobId];
    return transact(
      this.db,
      [storeName],
      "readwrite",
      initial,
      (tx, done) => {
        const store = tx.objectStore(storeName);
        const now = Date.now();
        onSuccess<unknown>(store.get(key), (stored) => {
          const value = fromStore(stored);
          const mail =
            value !== undefined && value.expiresAt > now
              ? value
              : { requested: 0, answered: 0, expiresAt: now + KEEP_MS };
          done(
            change(mail, () => {
              store.put(mail, key);
            }),
          );
        });
      },
      signal,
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
    return transact<Reply | null>(
      this.db,
      [storeName],
      "readonly",
      null,
      (tx, done) => {
        onSuccess<unknown>(tx.objectStore(storeName).get([ids.accountId, ids.jobId]), (stored) => {
          const mail = fromStore(stored);
          if (mail === undefined || mail.expiresAt <= Date.now()) return;
          const reply = parseApprovalMessage(mail.reply, ids);
          if (reply?.type === "approval.pending" && (mail.answered < ticket || mail.decision))
            return;
          done(reply);
        });
      },
      timeout(),
    );
  }

  async publish(message: Pending): Promise<void> {
    const { request } = message;
    const reply = parseApprovalMessage(message, request);
    if (reply === null) throw new Error("invalid approval pending");
    const signal = timeout();
    await this.prune(signal);
    await this.update(
      request,
      undefined,
      (mail, save) => {
        mail.expiresAt = Date.now() + KEEP_MS;
        mail.reply = reply;
        mail.answered = mail.requested;
        delete mail.decision;
        save();
      },
      signal,
    );
  }

  /** Only the worker holding this attempt calls this, during its ask wait. */
  take(ids: ApprovalIds, attempt: string): Promise<Decision | null> {
    return this.update<Decision | null>(ids, null, (mail, save) => {
      if (mail.reply?.type !== "approval.pending" || mail.reply.attempt !== attempt) return null;
      if (mail.answered !== mail.requested) {
        mail.answered = mail.requested;
        save();
      }
      return mail.decision ?? null;
    });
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

  async end(reply: Exclude<Reply, Pending>, attempt: string): Promise<void> {
    await this.update(reply, undefined, (mail, save) => {
      // An automatic job with no waiting page needs no mailbox entry.
      if (mail.requested === 0 && mail.reply === undefined) return;
      if (
        reply.type !== "approval.closed" &&
        (mail.reply === undefined || !("attempt" in mail.reply) || mail.reply.attempt !== attempt)
      )
        return;
      mail.reply = reply;
      delete mail.decision;
      save();
    });
  }

  private prune(signal: AbortSignal): Promise<void> {
    return commit(
      this.db,
      [storeName],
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

import type { JobOutcome } from "@rime/api-types";
import { isRecord } from "../api/error.ts";
import { hex32, counter } from "../signer/jobs.ts";
import { validSelection, type SharedSelection } from "../signer/shared-proposal.ts";
import { STORES, transact, type DbSource } from "../storage/index.ts";
import { onSuccess } from "../storage/db.ts";
import type { ApprovalDisplay, ApprovalPending } from "../sync/shared-types.ts";
import { isDisplay } from "../sync/shared-wire.ts";

const storeName = STORES.approvalMailbox;
const prefix = "shared";

export interface SharedApprovalRow {
  account: string;
  device: string;
  job: string;
  fence: number;
  digest: string;
  deadline: number;
  display: ApprovalDisplay;
  client: string;
  phase: "ready" | "submitted" | "accepted";
  selection?: SharedSelection;
  other?: boolean;
  approvalNotified?: true;
  expiresAt: number;
}

export function sharedHint(data: unknown) {
  if (!isRecord(data) || !hex32(data["account"])) return null;
  const { type, account, job } = data;
  if (type === "approval.tick") return { type, account } as const;
  if ((type === "approval.changed" || type === "approval.resume") && hex32(job))
    return { type, account, job } as const;
  return null;
}

function key({ account, device, job }: Pick<SharedApprovalRow, "account" | "device" | "job">) {
  return [prefix, account, device, job];
}

function rowFrom(value: unknown): SharedApprovalRow | undefined {
  if (!isRecord(value)) return undefined;
  const {
    account,
    device,
    job,
    fence,
    digest,
    deadline,
    display,
    client,
    phase,
    expiresAt,
    selection,
    other,
    approvalNotified,
  } = value;
  if (
    !hex32(account) ||
    !hex32(device) ||
    !hex32(job) ||
    !hex32(digest) ||
    !hex32(client) ||
    !counter(fence) ||
    fence < 1 ||
    !counter(deadline) ||
    deadline < 1 ||
    !counter(expiresAt) ||
    !isDisplay(display, 2) ||
    (phase !== "ready" && phase !== "submitted" && phase !== "accepted")
  )
    return undefined;
  const choice = selectionFrom(selection);
  return {
    account,
    device,
    job,
    fence,
    digest,
    deadline,
    display,
    client,
    phase,
    expiresAt,
    ...(choice !== undefined && validSelection(display, choice) ? { selection: choice } : {}),
    ...(other === true ? { other } : {}),
    ...(approvalNotified === true ? { approvalNotified } : {}),
  };
}

function selectionFrom(value: unknown): SharedSelection | undefined {
  if (!isRecord(value)) return undefined;
  if (value["action"] === "deny") return { action: "deny" };
  if (value["action"] === "once")
    return { action: "once", ...(value["template"] === "minimal" ? { template: "minimal" } : {}) };
  if (value["action"] === "always")
    return {
      action: "always",
      ...(value["peerWarningAccepted"] === true ? { peerWarningAccepted: true } : {}),
    };
  return undefined;
}

export class SharedMailbox {
  constructor(private readonly db: DbSource) {}

  list(account: string, device: string, signal?: AbortSignal): Promise<SharedApprovalRow[]> {
    return transact<SharedApprovalRow[]>(
      this.db,
      [storeName],
      "readonly",
      [],
      (tx, done) => {
        onSuccess<unknown[]>(
          tx
            .objectStore(storeName)
            .getAll(IDBKeyRange.bound([prefix, account, device], [prefix, account, device, []])),
          (values) => {
            done(
              values.flatMap((value) => {
                const row = rowFrom(value);
                return row !== undefined && row.account === account && row.device === device
                  ? [row]
                  : [];
              }),
            );
          },
        );
      },
      signal,
    );
  }

  read(
    ids: Pick<SharedApprovalRow, "account" | "device" | "job">,
    signal?: AbortSignal,
  ): Promise<SharedApprovalRow | undefined> {
    return transact<SharedApprovalRow | undefined>(
      this.db,
      [storeName],
      "readonly",
      undefined,
      (tx, done) => {
        onSuccess<unknown>(tx.objectStore(storeName).get(key(ids)), (value) => {
          done(rowFrom(value));
        });
      },
      signal,
    );
  }

  project(
    account: string,
    device: string,
    outcome: JobOutcome,
    pending: ApprovalPending | undefined,
    acceptedBy: string | undefined,
    signal: AbortSignal,
    origin?: string,
  ): Promise<boolean> {
    const ids = { account, device, job: outcome.job_id };
    const wait = outcome.approval;
    return this.update(
      ids,
      (old) => {
        if (wait === undefined || pending === undefined || wait.fence !== pending.approvalFence)
          return old === undefined ? false : undefined;
        const same = old?.fence === wait.fence && old.digest === pending.displayHash;
        if (
          same &&
          old.fence === wait.fence &&
          old.deadline === wait.deadline &&
          (acceptedBy === undefined || old.phase === "accepted")
        )
          return false;
        return {
          ...ids,
          fence: wait.fence,
          digest: pending.displayHash,
          deadline: wait.deadline,
          display: pending.display,
          client: pending.client,
          phase:
            acceptedBy === undefined
              ? same && old?.phase === "submitted"
                ? "submitted"
                : "ready"
              : "accepted",
          ...(acceptedBy !== undefined && acceptedBy !== device ? { other: true } : {}),
          ...(same && old?.approvalNotified === true ? { approvalNotified: true } : {}),
          ...(acceptedBy === undefined && same && old?.selection !== undefined
            ? { selection: old.selection }
            : {}),
          expiresAt: Date.now() + 48 * 60 * 60 * 1000,
        };
      },
      signal,
      origin,
    );
  }

  markApprovalNotified(form: SharedApprovalRow, signal: AbortSignal): Promise<boolean> {
    return this.update(
      form,
      (old) =>
        old?.fence === form.fence && old.digest === form.digest && old.approvalNotified !== true
          ? { ...old, approvalNotified: true }
          : false,
      signal,
    );
  }

  submit(
    form: SharedApprovalRow,
    selection: SharedSelection,
    now: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.update(
      form,
      (old) => {
        if (
          old?.phase !== "ready" ||
          old.fence !== form.fence ||
          old.digest !== form.digest ||
          old.deadline <= now ||
          !validSelection(old.display, selection)
        )
          return false;
        return { ...old, phase: "submitted", selection };
      },
      signal,
    );
  }

  private update(
    ids: Pick<SharedApprovalRow, "account" | "device" | "job">,
    change: (old: SharedApprovalRow | undefined) => SharedApprovalRow | undefined | false,
    signal?: AbortSignal,
    origin?: string,
  ): Promise<boolean> {
    const stores = origin === undefined ? [storeName] : [storeName, STORES.permissionLog];
    return transact(
      this.db,
      stores,
      "readwrite",
      false,
      (tx, done) => {
        const store = tx.objectStore(storeName);
        const id = key(ids);
        const update = () => {
          onSuccess<unknown>(store.get(id), (value) => {
            const next = change(rowFrom(value));
            if (next === false) return;
            if (next === undefined) store.delete(id);
            else store.put(next, id);
            done(true);
          });
        };
        if (origin === undefined) update();
        else
          onSuccess(
            tx
              .objectStore(STORES.permissionLog)
              .count([origin, ids.account, ids.device, "revoked"]),
            (count) => {
              if (count === 0) update();
            },
          );
      },
      signal,
    );
  }
}

export function clearSharedMailboxIn(tx: IDBTransaction, account: string, device: string): void {
  tx.objectStore(storeName).delete(
    IDBKeyRange.bound([prefix, account, device], [prefix, account, device, []]),
  );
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

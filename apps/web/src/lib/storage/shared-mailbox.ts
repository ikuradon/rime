// oxlint-disable import/max-dependencies, eslint/max-lines -- mailbox parsing and compare-and-update rules are shared by the worker and confirmation page
import type { JobOutcome } from "@rime/api-types";
import { isRecord } from "../api/error.ts";
import { hex32, counter } from "../signer/jobs.ts";
import { validSelection, type SharedSelection } from "../signer/shared-proposal.ts";
import { isTemplate } from "../signer/templates.ts";
import { STORES } from "./schema.ts";
import { transact, type DbSource } from "./db.ts";
import { onSuccess, write } from "./db.ts";
import type { ApprovalDisplay, ApprovalPending } from "../sync/shared-types.ts";
import { isDisplay } from "../sync/shared-wire.ts";
import { clearNotificationMailboxIn, recordCleanup } from "./notification-mailbox.ts";
import { observeCurrentDevice, sameActiveDevice, type CurrentDeviceRef } from "./current-device.ts";
import { jobDevice, jobSignal, sameJob, type JobWriter } from "./job-writer.ts";

const storeName = STORES.approvalMailbox;
const prefix = "shared";
const intentOnly = Symbol("notification cleanup only");
const alreadyStored = Symbol("the same choice is stored");
export const SHARED_APPROVAL_CHANNEL = "rime-shared-approval";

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
  notificationInstance?: string;
  revision?: number;
  origin?: string;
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

// oxlint-disable-next-line eslint/max-lines-per-function -- Decode the persisted form and validate its display and decision together.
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
    notificationInstance,
    revision,
    origin,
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
    ...(typeof notificationInstance === "string" ? { notificationInstance } : {}),
    ...(counter(revision) ? { revision } : {}),
    ...(typeof origin === "string" ? { origin } : {}),
  };
}

function selectionFrom(value: unknown): SharedSelection | undefined {
  if (!isRecord(value)) return undefined;
  if (value["action"] === "deny") return { action: "deny" };
  if (value["action"] === "once")
    return {
      action: "once",
      ...(isTemplate(value["template"]) ? { template: value["template"] } : {}),
    };
  if (value["action"] === "always")
    return {
      action: "always",
      ...(value["peerWarningAccepted"] === true ? { peerWarningAccepted: true } : {}),
    };
  return undefined;
}

function sameSelection(left: SharedSelection | undefined, right: SharedSelection): boolean {
  return JSON.stringify(left) === JSON.stringify(selectionFrom(right));
}

/** Diagnostics only (R1d-2): a missing or failing callback never changes what is saved. */
function reportProjected(
  projected: ((row: Pick<SharedApprovalRow, "fence" | "phase">) => void) | undefined,
  { fence, phase }: SharedApprovalRow,
): void {
  try {
    projected?.({ fence, phase });
  } catch {
    // The projection continues as if no one listened.
  }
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

  async readForJob(
    ids: Pick<SharedApprovalRow, "account" | "device" | "job">,
    writer: JobWriter | undefined,
    signal: AbortSignal,
  ): Promise<SharedApprovalRow | undefined> {
    if (writer === undefined) return undefined;
    const ref = jobDevice(writer);
    const row = await this.read(ids, jobSignal(writer, signal));
    return ref !== undefined && row?.revision === ref.revision && row.origin === ref.origin
      ? row
      : undefined;
  }

  // oxlint-disable-next-line eslint/max-lines-per-function -- The verified outcome and observed row govern one projection.
  async project(
    account: string,
    device: string,
    outcome: JobOutcome,
    pending: ApprovalPending | undefined,
    acceptedBy: string | undefined,
    signal: AbortSignal,
    origin?: string,
    writer?: JobWriter,
    /** Diagnostics only: the row this projection puts (the last one when it is retried). */
    projected?: (row: Pick<SharedApprovalRow, "fence" | "phase">) => void,
  ): Promise<boolean> {
    const ids = { account, device, job: outcome.job_id };
    const ref = writer === undefined ? undefined : jobDevice(writer);
    if (ref === undefined || ref.account !== account || ref.key !== device || ref.origin !== origin)
      return false;
    let concurrentlyChanged = false;
    const wait = outcome.approval;
    // Only the ends that the server names: a state that this version does not know can still change.
    const ended = ["completed", "closed", "expired_with_response"].includes(outcome.state);
    // oxlint-disable-next-line eslint/max-lines-per-function -- Compare and construct the projected form in one transaction.
    const apply = (expected: SharedApprovalRow | undefined) =>
      this.update(
        ids,
        (old) => {
          if (JSON.stringify(old) !== JSON.stringify(expected)) {
            concurrentlyChanged = true;
            return false;
          }
          if (old?.revision === ref.revision && wait !== undefined && old.fence > wait.fence)
            return false;
          if (wait === undefined || pending === undefined || wait.fence !== pending.approvalFence)
            return old === undefined ? intentOnly : undefined;
          const same =
            old?.revision === ref.revision &&
            old.fence === wait.fence &&
            old.digest === pending.displayHash;
          if (
            same &&
            old.deadline === wait.deadline &&
            (acceptedBy === undefined || old.phase === "accepted")
          )
            return acceptedBy === undefined ? false : intentOnly;
          const next: SharedApprovalRow = {
            ...ids,
            fence: wait.fence,
            revision: ref.revision,
            origin: ref.origin,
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
            ...(same && old?.notificationInstance !== undefined
              ? { notificationInstance: old.notificationInstance }
              : {}),
            ...(acceptedBy === undefined && same && old?.selection !== undefined
              ? { selection: old.selection }
              : {}),
            expiresAt: Date.now() + 48 * 60 * 60 * 1000,
          };
          reportProjected(projected, next);
          return next;
        },
        signal,
        ref,
        writer,
        pending === undefined || acceptedBy !== undefined
          ? { fence: wait?.fence, ended }
          : undefined,
      );
    const applied = await apply(await this.read(ids, signal));
    // A page can submit while this job owns its lock. Reevaluate once from the latest row.
    return concurrentlyChanged ? apply(await this.read(ids, signal)) : applied;
  }

  markApprovalNotified(
    form: SharedApprovalRow,
    signal: AbortSignal,
    writer?: JobWriter,
    instance?: string,
  ): Promise<boolean> {
    const ref = writer === undefined ? undefined : jobDevice(writer);
    if (
      ref === undefined ||
      ref.account !== form.account ||
      ref.key !== form.device ||
      ref.revision !== form.revision
    )
      return Promise.resolve(false);
    return this.update(
      form,
      (old) =>
        JSON.stringify(old) === JSON.stringify(form) &&
        old !== undefined &&
        (old.approvalNotified !== true ||
          (instance !== undefined && old.notificationInstance !== instance))
          ? {
              ...old,
              approvalNotified: true,
              ...(instance === undefined ? {} : { notificationInstance: instance }),
            }
          : false,
      signal,
      ref,
      writer,
    );
  }

  /**
   * True once `selection` is the stored choice of this form: saved now, or already there (t544: an earlier press whose
   * save had an unknown end). False when the form is no longer current or another choice was saved.
   */
  async submit(
    form: SharedApprovalRow,
    selection: SharedSelection,
    now: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (form.origin === undefined) return false;
    const ref = await observeCurrentDevice(
      this.db,
      form.origin,
      { account: form.account, key: form.device },
      signal,
    );
    if (ref === undefined || ref.revision !== form.revision) return false;
    return this.update(
      form,
      (old) => {
        if (
          old === undefined ||
          old.phase === "accepted" ||
          old.revision !== form.revision ||
          old.origin !== form.origin ||
          old.fence !== form.fence ||
          old.digest !== form.digest ||
          old.deadline <= now ||
          !validSelection(old.display, selection)
        )
          return false;
        if (old.phase === "submitted")
          return sameSelection(old.selection, selection) ? alreadyStored : false;
        return { ...old, phase: "submitted", selection };
      },
      signal,
      ref,
    );
  }

  private update(
    ids: Pick<SharedApprovalRow, "account" | "device" | "job">,
    change: (
      old: SharedApprovalRow | undefined,
    ) => SharedApprovalRow | undefined | false | typeof intentOnly | typeof alreadyStored,
    signal?: AbortSignal,
    ref?: CurrentDeviceRef,
    writer?: JobWriter,
    cleanup?: { fence: number | undefined; ended: boolean },
  ): Promise<boolean> {
    /** The row an earlier run asked for. That run may have been stored although the browser said it was not. */
    let asked: { row: string | undefined } | undefined;
    return write(
      this.db,
      "approval-with-revocation-check",
      false,
      (tx, done) => {
        const store = tx.objectStore(storeName);
        const id = key(ids);
        const update = () => {
          onSuccess<unknown>(store.get(id), (value) => {
            const old = rowFrom(value);
            if (asked !== undefined && JSON.stringify(old) === asked.row) {
              done(true);
              return;
            }
            const next = change(old);
            if (next === false) return;
            if (next === alreadyStored) {
              done(true);
              return;
            }
            if (cleanup !== undefined) recordCleanup(tx, ids, cleanup.fence, ref, cleanup.ended);
            if (next === intentOnly) return;
            asked = { row: JSON.stringify(rowFrom(next)) };
            if (next === undefined) store.delete(id);
            else store.put(next, id);
            done(true);
          });
        };
        if (ref === undefined) return;
        sameActiveDevice(tx, this.db, ref, () => {
          if (writer === undefined) update();
          else sameJob(tx, writer, ref, ids.job, update);
        });
      },
      writer === undefined ? signal : jobSignal(writer, signal),
    );
  }
}

export function clearSharedMailboxIn(tx: IDBTransaction, account: string, device: string): void {
  tx.objectStore(storeName).delete(
    IDBKeyRange.bound([prefix, account, device], [prefix, account, device, []]),
  );
  clearNotificationMailboxIn(tx, account, device);
}

/** Goes on with the kit attempt of this tab after a reload (t549). */
import { devices } from "../account/index.ts";
import { isRecord } from "../api/error.ts";
import { listOps, qrStartWindow } from "../storage/index.ts";
import type { Account } from "./account-flow.ts";
import type { KitJob } from "./app.svelte.ts";
import { kitProgress } from "./devices.ts";
import { dropKitNote, readKitNote, type KitNote } from "./kit-note.ts";
import { closeAttempt } from "./kit-offer.ts";
import { within } from "./storage-stall.ts";

/** A main database that stopped answering must not keep the page from showing the attempt. */
const RECORDS_MS = 3000;

/**
 * True when this browser's own records show that the note's enrollments are a kit's. A saved request names an enrollment
 * only by its id, so besides that, every start that can still be open has to be for a kit: then an id that was changed by
 * hand cannot name a browser that is being added.
 */
async function offeredHere({ rt, api }: Account, note: KitNote): Promise<boolean> {
  const prefix = `${api.origin} ${note.device} POST /v1/enrollments`;
  // Twice the time in which the server can still accept a started enrollment.
  const since = Date.now() - 2 * qrStartWindow * 1000;
  const ops = await listOps(rt.db);
  const open = new Set(
    ops
      .filter(({ kind, createdAt }) => kind === prefix && createdAt > since)
      .map(({ detail }) => startedKit(detail)),
  );
  return (
    open.has(note.key) &&
    !open.has(undefined) &&
    [note.enrollments.user, note.enrollments.signer].every((id) =>
      ops.some(({ kind }) => kind === `${prefix}/${id}/messages`),
    )
  );
}

/** The key of the kit that a saved start is for; `undefined` if it is for a browser or cannot be read. */
function startedKit(detail: Uint8Array | null): string | undefined {
  try {
    const body: unknown = JSON.parse(new TextDecoder().decode(detail ?? undefined));
    const spec = isRecord(body) ? body["spec"] : undefined;
    if (!isRecord(spec) || spec["new_device_kind"] !== "recovery_kit") return undefined;
    const key = spec["new_device_key"];
    return typeof key === "string" ? key : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The attempt that this tab was waiting for before a reload. Its registration lease is gone, so there is nothing to
 * finish here. Without proof that the enrollments are this kit's (`offeredHere`), it can be waited for, not given up.
 */
export async function restoreKit(account: Account): Promise<KitJob | undefined> {
  const note = readKitNote();
  if (note === undefined) return undefined;
  if (note.account !== account.accountId || note.device !== account.key.publicKey) {
    dropKitNote();
    return undefined;
  }
  const { key, pairs, enrollments } = note;
  const job: KitJob = {
    account: note.account,
    key,
    pairs,
    finish: () => Promise.resolve(),
  };
  if (!(await within(offeredHere(account, note), RECORDS_MS, false))) return job;
  return {
    ...job,
    /**
     * The ids come from the note and may belong to another attempt, so the server's answers count only when the list
     * shows the same end for this kit. Otherwise it is not known what happened to it, and the wait goes on.
     */
    async giveUp(closed) {
      const outcome = await closeAttempt(account.api, enrollments);
      const progress = kitProgress(await devices(account.api), job, account.api.now());
      if (progress !== (outcome === "active" ? "member" : "ended"))
        throw new Error("the answers are not about the kit on show");
      if (outcome !== "active") closed?.(outcome);
      return outcome;
    },
  };
}

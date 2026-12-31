// oxlint-disable import/max-dependencies -- one offer joins the log, the lease, the API and its own records
import { cancelEnrollment, devices, registrationClient } from "../account/index.ts";
import { confirmOfferAnchor, offerAnchor, sealGate } from "../account/offer-anchor.ts";
import { offerDevice, pairingInvite, reshareOperation, storedSource } from "../account/reshare.ts";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import {
  finishOfferedReshare,
  loadEnrollment,
  loadOp,
  observeCurrentPairing,
} from "../storage/index.ts";
import type { Account } from "./account-flow.ts";
import { snapshotOf } from "./client-settings.ts";
import { kitProgress } from "./devices.ts";
import { startRegistration } from "./not-started.ts";
import type { BrowserOffer, KitGiveUp } from "./qr-offer.ts";
import { within } from "./storage-stall.ts";

/** Deleting this attempt's rows never holds the page longer: a main database can stop answering. */
const CLEANUP_MS = 3000;

/** `active`: the server does not cancel an active enrollment. A failure without an answer is thrown. */
async function closeEnrollment(api: ApiClient, id: string): Promise<KitGiveUp> {
  try {
    await cancelEnrollment(api, id);
    return "given-up";
  } catch (error) {
    if (error instanceof ApiFailure) {
      if (error.code === "enrollment_closed" || error.code === "not_found") return "ended";
      if (error.code === "conflict") return "active";
    }
    throw error;
  }
}

/**
 * Closes the two enrollments of one attempt by their ids, never by the kit's key: a cancel cannot reach another attempt,
 * and the server refuses it for an active enrollment. A kit needs both, so it can no longer become active once either is
 * closed. Only the server's own confirmation of a cancel is `given-up`.
 */
export async function closeAttempt(
  client: ApiClient,
  enrollments: NonNullable<BrowserOffer["enrollments"]>,
): Promise<KitGiveUp> {
  const request = client.withRequestTimeout(10_000).interruptOnAbort();
  const user = await closeEnrollment(request, enrollments.user);
  const signer = await closeEnrollment(request, enrollments.signer);
  if (user === "given-up" || signer === "given-up") return "given-up";
  return user === "ended" || signer === "ended" ? "ended" : "active";
}

/** The kit keeps its pending enrollment when the donor's page or lease ends. */
// oxlint-disable-next-line eslint/max-lines-per-function -- Finishing uses the rows observed under the original offer lease.
export async function addKit(
  { rt, key, accountId, api: client, log }: Account,
  inviteUri: string,
  name: string,
  signal?: AbortSignal,
): Promise<BrowserOffer> {
  const { device_key: kitKey } = pairingInvite(inviteUri, rt.origin);
  const lease = await startRegistration(rt.db, {
    kind: "offer",
    origin: rt.origin,
    expected: key.publicKey,
    ...(signal !== undefined && { signal }),
  });
  const { writer } = lease;
  const api = registrationClient(client, writer);
  try {
    const snapshot = await snapshotOf(log, true);
    const selected = await observeCurrentPairing(writer, rt.origin, {
      key: key.publicKey,
      account: accountId,
    });
    if (selected?.identity?.accountId !== accountId) throw new ApiFailure("storage_failed");
    // 復旧の後は、ペアリングのアンカー（P 以前）ではなく、越えた H+1 のアンカーを渡す。
    const pairing = selected.identity.anchor;
    const anchor = offerAnchor(rt.wasm, pairing, snapshot);
    // 両方の用途が ticket を得た後、封の前にログを読み直す。途中で復旧が終わっていれば、どちらも封をせずに止める。
    const gate = sealGate(2, () =>
      confirmOfferAnchor(rt.wasm, pairing, anchor, () => snapshotOf(log, true)),
    );
    const source = storedSource(rt.wasm, writer, key, accountId, anchor, gate);
    const operations = { user: reshareOperation(), signer: reshareOperation() };
    const pairs = await offerDevice(
      rt.wasm,
      writer,
      api,
      source,
      inviteUri,
      name,
      "recovery_kit",
      operations,
    );
    const cleanup = await Promise.all(
      (["user", "signer"] as const).map(async (purpose) => {
        const id = pairs[purpose].enrollmentId;
        const { startId, contributionId } = operations[purpose];
        const [enrollment, start, contribution] = await Promise.all([
          loadEnrollment(writer, id),
          loadOp(writer, startId),
          loadOp(writer, contributionId),
        ]);
        return { id, expected: { enrollment, start, contribution } };
      }),
    );
    const pairIds = { user: pairs.user.pairId, signer: pairs.signer.pairId };
    const enrollments = { user: pairs.user.enrollmentId, signer: pairs.signer.enrollmentId };
    const scope = { account: accountId, key: kitKey, pairs: pairIds };
    const completed = async () => {
      const list = await devices(api);
      if (list.account_id !== accountId) throw new ApiFailure("invalid_response");
      return kitProgress(list, scope, api.now()) === "member";
    };
    /**
     * Ends the lease, after deleting the rows when they are of no use any more. Rows that cannot be deleted in time are
     * kept, as after an expiry; ending the lease stops their writes.
     */
    const release = async (discard: boolean) => {
      if (discard && !lease.signal.aborted) {
        const rows = cleanup.map(({ id, expected }) => finishOfferedReshare(writer, id, expected));
        await within(Promise.all(rows), CLEANUP_MS, []);
      }
      await within<unknown>(lease.end(), CLEANUP_MS, null);
    };
    return {
      completed,
      pairs: pairIds,
      enrollments,
      /**
       * Safe to repeat after a lost answer, and after the lease has ended. `closed` runs as soon as the server's answers
       * show that the attempt is over, before the local clean-up, which can take seconds.
       */
      async giveUp(closed?: (outcome: KitGiveUp) => void): Promise<KitGiveUp> {
        const outcome = await closeAttempt(client, enrollments);
        if (outcome === "active") return outcome;
        closed?.(outcome);
        await release(true);
        return outcome;
      },
      async finish() {
        // The publication is already confirmed by the caller. Preserve unmatched rows.
        const done = !lease.signal.aborted && (await completed().catch(() => false));
        await release(done);
      },
    };
  } catch (error) {
    await lease.end().catch(() => {});
    throw error;
  }
}

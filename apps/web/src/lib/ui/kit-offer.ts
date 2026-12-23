import { devices } from "../account/devices.ts";
import { cancelEnrollment } from "../account/initial.ts";
import { confirmOfferAnchor, offerAnchor, sealGate } from "../account/offer-anchor.ts";
import { offerDevice, pairingInvite, reshareOperation, storedSource } from "../account/reshare.ts";
import { registrationClient } from "../account/writer-client.ts";
import { ApiFailure, type ApiClient } from "../api/index.ts";
import {
  acquireRegistration,
  finishOfferedReshare,
  loadEnrollment,
  loadOp,
  observeCurrentPairing,
} from "../storage/index.ts";
import type { Account } from "./account-flow.ts";
import { snapshotOf } from "./client-settings.ts";

/** `active`: the kit became active first, so nothing was cancelled. */
export type KitGiveUp = "given-up" | "active";

/** False when the enrollment is active: the server does not cancel it. A failure without an answer is thrown. */
async function closeEnrollment(api: ApiClient, id: string): Promise<boolean> {
  try {
    await cancelEnrollment(api, id);
    return true;
  } catch (error) {
    if (error instanceof ApiFailure) {
      if (error.code === "enrollment_closed" || error.code === "not_found") return true;
      if (error.code === "conflict") return false;
    }
    throw error;
  }
}

/** The kit keeps its pending enrollment when the donor's page or lease ends. */
// oxlint-disable-next-line eslint/max-lines-per-function -- Finishing uses the rows observed under the original offer lease.
export async function addKit(
  { rt, key, accountId, api: client, log }: Account,
  inviteUri: string,
  name: string,
  signal?: AbortSignal,
): Promise<{
  finish(): Promise<void>;
  completed(): Promise<boolean>;
  giveUp(): Promise<KitGiveUp>;
}> {
  const invite = pairingInvite(inviteUri, rt.origin);
  const lease = await acquireRegistration(rt.db, {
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
    const completed = async () => {
      const list = await devices(api);
      if (list.account_id !== accountId) throw new ApiFailure("invalid_response");
      const kit = list.devices.find((device) => device.device_key === invite.device_key);
      return (
        kit?.kind === "recovery_kit" &&
        (kit.state === "active" || kit.state === "revocation_pending") &&
        (["user", "signer"] as const).every((purpose) =>
          kit.pairs.some(
            (pair) =>
              pair.state === "active" &&
              pair.purpose === purpose &&
              pair.pair_id === pairs[purpose].pairId,
          ),
        )
      );
    };
    const discard = () =>
      Promise.all(cleanup.map(({ id, expected }) => finishOfferedReshare(writer, id, expected)));
    return {
      completed,
      /**
       * Closes the two enrollments of this attempt by their ids, never by the kit's key: a cancel cannot reach another
       * attempt, and the server refuses it for an active enrollment. A kit needs both, so it can no longer become
       * active once either is closed. Safe to repeat after a lost answer, and after the lease has ended.
       */
      async giveUp() {
        const request = client.withRequestTimeout(10_000).interruptOnAbort();
        const user = await closeEnrollment(request, pairs.user.enrollmentId);
        const signer = await closeEnrollment(request, pairs.signer.enrollmentId);
        if (!user && !signer) return "active";
        // The rows are of no use any more; ones that cannot be deleted are kept, as after an expiry.
        if (!lease.signal.aborted) await discard().catch(() => {});
        await lease.end().catch(() => {});
        return "given-up";
      },
      async finish() {
        try {
          if (!lease.signal.aborted && (await completed())) await discard();
        } catch {
          // The publication is already confirmed by the caller. Preserve unmatched rows.
        } finally {
          await lease.end();
        }
      },
    };
  } catch (error) {
    await lease.end().catch(() => {});
    throw error;
  }
}

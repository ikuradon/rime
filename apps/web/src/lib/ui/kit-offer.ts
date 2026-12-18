import { devices } from "../account/devices.ts";
import { confirmOfferAnchor, offerAnchor, sealGate } from "../account/offer-anchor.ts";
import { offerDevice, pairingInvite, reshareOperation, storedSource } from "../account/reshare.ts";
import { registrationClient } from "../account/writer-client.ts";
import { ApiFailure } from "../api/index.ts";
import {
  acquireRegistration,
  finishOfferedReshare,
  loadEnrollment,
  loadOp,
  observeCurrentPairing,
} from "../storage/index.ts";
import type { Account } from "./account-flow.ts";
import { snapshotOf } from "./client-settings.ts";

/** The kit keeps its pending enrollment when the donor's page or lease ends. */
// oxlint-disable-next-line eslint/max-lines-per-function -- Finishing uses the rows observed under the original offer lease.
export async function addKit(
  { rt, key, accountId, api: client, log }: Account,
  inviteUri: string,
  name: string,
  signal?: AbortSignal,
): Promise<{ finish(): Promise<void>; completed(): Promise<boolean> }> {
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
    return {
      completed,
      async finish() {
        try {
          if (!lease.signal.aborted && (await completed())) {
            await Promise.all(
              cleanup.map(({ id, expected }) => finishOfferedReshare(writer, id, expected)),
            );
          }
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

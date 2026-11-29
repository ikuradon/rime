import { ApiFailure } from "../api/index.ts";
import { donorTarget, QrChecking, settleDonor } from "../account/qr-cleanup.ts";
import { offerReshare, pairingInvite, reshareOperation, storedSource } from "../account/reshare.ts";
import { registrationClient } from "../account/writer-client.ts";
import { acquireRegistration, observeCurrentPairing, recordQr } from "../storage/index.ts";
import type { Account } from "./account-flow.ts";
import { ignoreChecking, withCleanupKey } from "./qr-cleanup-key.ts";

// oxlint-disable-next-line eslint/max-lines-per-function -- The lease owns both starts and the callback for cleanup.
export async function addQrDevice(
  account: Account,
  inviteUri: string,
  name: string,
  kind: DeviceKind,
  signal?: AbortSignal,
): Promise<{ finish(): Promise<void>; completed(): Promise<boolean> }> {
  const { rt, key, accountId } = account;
  const invite = pairingInvite(inviteUri, rt.origin);
  const scope = {
    origin: rt.origin,
    key: key.publicKey,
    account: accountId,
    peer: invite.device_key,
  };
  let started = false;
  const lease = await acquireRegistration(rt.db, {
    kind: "offer",
    origin: rt.origin,
    expected: key.publicKey,
    ...(signal !== undefined && { signal }),
    async cleanupQr(writer) {
      if (!started) return;
      await withCleanupKey(rt, writer, scope, (api) =>
        settleDonor(writer, api, scope).catch(ignoreChecking),
      );
    },
  });
  const { writer } = lease;
  const api = registrationClient(account.api.interruptOnAbort(), writer);
  try {
    const selected = await observeCurrentPairing(writer, rt.origin, {
      key: key.publicKey,
      account: accountId,
    });
    if (selected?.identity?.accountId !== accountId) throw new ApiFailure("storage_failed");
    const check = api.withSignal(AbortSignal.timeout(20_000));
    await settleDonor(writer, check, scope);
    const target = await donorTarget(check, scope);
    if (target?.pairs.some((pair) => pair.state === "active") === true)
      throw new QrChecking("saved");
    if (target?.state === "revoked") throw new ApiFailure("enrollment_closed");
    const source = storedSource(rt.wasm, writer, key, accountId, selected.identity.anchor);
    started = true;
    const offer = async (purpose: "user" | "signer") => {
      const operation = reshareOperation();
      const evidence = { id: operation.startId, purpose, contribution: operation.contributionId };
      await recordQr(writer, scope, evidence);
      return offerReshare(rt.wasm, writer, api, source, inviteUri, name, kind, purpose, operation, {
        beforeSend: (ts) => recordQr(writer, scope, { ...evidence, ts }),
        ticket: (id, expiresAt) =>
          recordQr(writer, scope, { ...evidence, ticket: { id, expiresAt } }),
        accepted: (pair) => recordQr(writer, scope, { ...evidence, pair }),
      });
    };
    const [user, signer] = await Promise.all([offer("user"), offer("signer")]);
    return {
      finish: () => lease.end(),
      async completed() {
        const current = await donorTarget(api, scope);
        return (
          current?.state === "active" &&
          current.pairs.some(
            (pair) =>
              pair.state === "active" && pair.purpose === "user" && pair.pair_id === user.pairId,
          ) &&
          current.pairs.some(
            (pair) =>
              pair.state === "active" &&
              pair.purpose === "signer" &&
              pair.pair_id === signer.pairId,
          )
        );
      },
    };
  } catch (error) {
    await lease.end().catch(() => {});
    throw error;
  }
}
import type { DeviceKind } from "@rime/api-types";

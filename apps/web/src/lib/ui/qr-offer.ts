import { ApiFailure } from "../api/index.ts";
import type { DeviceList } from "@rime/api-types";
import {
  donorTarget,
  hasRetainedDonorEvidence,
  QrChecking,
  settleDonor,
} from "../account/qr-cleanup.ts";
import { offerReshare, pairingInvite, reshareOperation, storedSource } from "../account/reshare.ts";
import { registrationClient } from "../account/writer-client.ts";
import { acquireRegistration, observeCurrentPairing, recordQr } from "../storage/index.ts";
import type { Account } from "./account-flow.ts";
import { withCleanupKey } from "./qr-cleanup-key.ts";

function validateRetained(list: DeviceList, peer: string, retained: string): void {
  const target = list.devices.find((entry) => entry.device_key === peer);
  const active = target?.pairs.filter((pair) => pair.state === "active");
  if (
    target?.state !== "enrolling" ||
    target.kind !== "browser" ||
    active?.length !== 1 ||
    active[0]?.purpose !== "user" ||
    active[0].pair_id !== retained ||
    target.pairs.some((pair) => pair.state === "pending")
  )
    throw new QrChecking("saved");
}

// oxlint-disable-next-line eslint/max-lines-per-function -- The lease owns both starts and the callback for cleanup.
export async function addQrDevice(
  account: Account,
  inviteUri: string,
  name: string,
  signal?: AbortSignal,
): Promise<{ finish(): Promise<void>; completed(): Promise<boolean>; retryingSigner?: true }> {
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
      await withCleanupKey(rt, writer, scope, async (api) => {
        await settleDonor(writer, api, scope);
      });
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
    const target = await settleDonor(writer, check, scope, true);
    if (target?.state === "revoked") throw new ApiFailure("enrollment_closed");
    const active = target?.pairs.filter((pair) => pair.state === "active") ?? [];
    const retained = active[0];
    if (
      retained !== undefined &&
      (target?.state !== "enrolling" ||
        target.kind !== "browser" ||
        active.length !== 1 ||
        retained.purpose !== "user" ||
        !(await hasRetainedDonorEvidence(writer, check, scope, retained.pair_id)))
    )
      throw new QrChecking("saved");
    if (target?.pairs.some((pair) => pair.state === "pending") === true)
      throw new QrChecking("pending");
    const source = storedSource(rt.wasm, writer, key, accountId, selected.identity.anchor);
    started = true;
    const offer = async (purpose: "user" | "signer", userPair?: string) => {
      const operation = reshareOperation();
      const evidence = { id: operation.startId, purpose, contribution: operation.contributionId };
      await recordQr(writer, scope, evidence);
      return offerReshare(
        rt.wasm,
        writer,
        api,
        source,
        inviteUri,
        name,
        "browser",
        purpose,
        operation,
        {
          ...(userPair !== undefined && {
            validate: (list: DeviceList) => {
              validateRetained(list, scope.peer, userPair);
            },
          }),
          beforeSend: (ts) => recordQr(writer, scope, { ...evidence, ts }),
          ticket: (id, expiresAt) =>
            recordQr(writer, scope, { ...evidence, ticket: { id, expiresAt } }),
          accepted: (pair) => recordQr(writer, scope, { ...evidence, pair }),
        },
        userPair,
      );
    };
    const [userPairId, signer] =
      retained === undefined
        ? await Promise.all([offer("user").then((user) => user.pairId), offer("signer")])
        : [retained.pair_id, await offer("signer", retained.pair_id)];
    return {
      ...(retained !== undefined && { retryingSigner: true }),
      finish: () => lease.end(),
      async completed() {
        const current = await donorTarget(api, scope);
        return (
          current?.state === "active" &&
          current.pairs.some(
            (pair) =>
              pair.state === "active" && pair.purpose === "user" && pair.pair_id === userPairId,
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

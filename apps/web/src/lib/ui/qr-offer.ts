// oxlint-disable import/max-dependencies -- one offer joins the log, the lease, the API and its own records
import { ApiFailure, type ApiClient } from "../api/index.ts";
import type { DeviceList } from "@rime/api-types";
import {
  donorTarget,
  hasRetainedDonorEvidence,
  QrChecking,
  settleDonor,
} from "../account/qr-cleanup.ts";
import {
  offerReshareOn,
  pairingInvite,
  qrChannel,
  reshareOperation,
  storedSource,
  type ReshareChannel,
} from "../account/reshare.ts";
import { confirmOfferAnchor, offerAnchor, sealGate } from "../account/offer-anchor.ts";
import { registrationClient } from "../account/writer-client.ts";
import {
  observeCurrentPairing,
  recordQr,
  type RegistrationLease,
  type QrScope,
} from "../storage/index.ts";
import type { Account } from "./account-flow.ts";
import { startRegistration } from "./not-started.ts";
import { withCleanupKey } from "./qr-cleanup-key.ts";
import { snapshotOf } from "./client-settings.ts";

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

/**
 * `given-up`: the server confirmed a cancel. `ended`: the enrollments were closed or gone already, by an earlier cancel or
 * by themselves. `active`: the kit became active first, so nothing was cancelled.
 */
export type KitGiveUp = "given-up" | "ended" | "active";

export interface BrowserOffer {
  finish(): Promise<void>;
  completed(): Promise<boolean>;
  retryingSigner?: true;
  /** Recovery kits only: ends exactly this attempt (`addKit`). */
  giveUp?: (closed?: (outcome: KitGiveUp) => void) => Promise<KitGiveUp>;
  /** This attempt's pair per purpose (docs/ui-s5-plan.md 2.6): read only, for telling it from another attempt. */
  readonly pairs?: { readonly user: string; readonly signer: string };
  /** Recovery kits only: what `giveUp` cancels, for the note that survives a reload (`kit-note.ts`). */
  readonly enrollments?: { readonly user: string; readonly signer: string };
}

/** What a device list says about one attempt's device (docs/ui-s5-plan.md 2.5). */
export type AttemptAdded = "added" | "peer-active" | "absent" | "mismatch";

/** The `completed()` condition on the other device's entry: active, with this attempt's pair for each purpose. */
function targetAdded(
  target: DeviceList["devices"][number] | undefined,
  pairs: { user: string; signer: string } | undefined,
): Exclude<AttemptAdded, "mismatch"> {
  if (target?.state !== "active") return "absent";
  const has = (purpose: "user" | "signer", id: string) =>
    target.pairs.some(
      (pair) => pair.state === "active" && pair.purpose === purpose && pair.pair_id === id,
    );
  return pairs !== undefined && has("user", pairs.user) && has("signer", pairs.signer)
    ? "added"
    : "peer-active";
}

/**
 * The one place for the `completed()` condition, as a pure check of a list read after the attempt (2.5): the list's
 * account is the attempt's, the other device is active, and both of this attempt's pairs (by purpose and id) are active.
 */
export function attemptAdded(
  list: DeviceList,
  scope: { account: string; peer: string },
  pairs: { user: string; signer: string } | undefined,
): AttemptAdded {
  if (list.account_id !== scope.account) return "mismatch";
  return targetAdded(
    list.devices.find((device) => device.device_key === scope.peer),
    pairs,
  );
}

// oxlint-disable-next-line eslint/require-await -- Invalid QR input is reported as a rejected promise.
export async function addQrDevice(
  account: Account,
  inviteUri: string,
  name: string,
  signal?: AbortSignal,
): Promise<BrowserOffer> {
  const invite = pairingInvite(inviteUri, account.rt.origin);
  return offerBrowser(
    account,
    name,
    () => Promise.resolve(qrChannel(account.rt.wasm, account.key, invite)),
    signal,
  );
}

// oxlint-disable-next-line eslint/max-lines-per-function -- The lease owns both starts and the callback for cleanup.
export async function offerBrowser(
  account: Account,
  name: string,
  select: (lease: RegistrationLease, api: ApiClient) => Promise<ReshareChannel>,
  signal?: AbortSignal,
  mode?: "sas",
): Promise<BrowserOffer> {
  const { rt, key, accountId } = account;
  let cleanupScope: QrScope | undefined;
  const lease = await startRegistration(rt.db, {
    kind: "offer",
    origin: rt.origin,
    expected: key.publicKey,
    ...(signal !== undefined && { signal }),
    ...(mode !== undefined && { mode }),
    async cleanupQr(writer) {
      const scope = cleanupScope;
      if (scope === undefined) return;
      await withCleanupKey(rt, writer, scope, async (api) => {
        await settleDonor(writer, api, scope);
      });
    },
  });
  const { writer } = lease;
  const api = registrationClient(account.api.interruptOnAbort(), writer);
  try {
    let snapshot = await snapshotOf(account.log, true);
    const selected = await observeCurrentPairing(writer, rt.origin, {
      key: key.publicKey,
      account: accountId,
    });
    if (selected?.identity?.accountId !== accountId) throw new ApiFailure("storage_failed");
    // 復旧の後は、ペアリングのアンカー（P 以前）ではなく、越えた H+1 のアンカーを渡す。渡せなければ相手を待つ前に止める。
    const pairing = selected.identity.anchor;
    let anchor = offerAnchor(rt.wasm, pairing, snapshot);
    const channel = await select(lease, api);
    if (mode === "sas") {
      snapshot = await snapshotOf(account.log, true);
      anchor = offerAnchor(rt.wasm, pairing, snapshot);
    }
    const scope = {
      origin: rt.origin,
      key: key.publicKey,
      account: accountId,
      peer: channel.recipientKey,
    };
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
    // この試みの用途（二用途、または保ったユーザー用の後の署名用だけ）が ticket を得た後、封の前にログを読み直す。
    // 相手の選択や donor の片付けの間に復旧が終わっていれば、どの用途も封をせずに止める。
    const selectedAnchor = anchor;
    const gate = sealGate(retained === undefined ? 2 : 1, () =>
      confirmOfferAnchor(rt.wasm, pairing, selectedAnchor, () => snapshotOf(account.log, true)),
    );
    const source = storedSource(rt.wasm, writer, key, accountId, anchor, gate);
    cleanupScope = scope;
    const offer = async (purpose: "user" | "signer", userPair?: string) => {
      const operation = reshareOperation();
      const evidence = { id: operation.startId, purpose, contribution: operation.contributionId };
      await recordQr(writer, scope, evidence);
      return offerReshareOn(
        rt.wasm,
        writer,
        api,
        source,
        channel,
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
    const pairs = { user: userPairId, signer: signer.pairId };
    return {
      ...(retained !== undefined && { retryingSigner: true }),
      pairs,
      finish: () => lease.end(),
      async completed() {
        // `donorTarget` keeps its account check (a different account is `invalid_response`).
        return targetAdded(await donorTarget(api, scope), pairs) === "added";
      },
    };
  } catch (error) {
    await lease.end().catch(() => {});
    throw error;
  }
}

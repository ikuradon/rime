// oxlint-disable import/max-dependencies -- The SAS handoff connects the comparison to the shared registration flow.
import { RecipientEnrollment } from "../account/index.ts";
import { QrChecking } from "../account/qr-cleanup.ts";
import type { DeviceKey, SasSource } from "../account/wasm.ts";
import { ApiFailure } from "../api/index.ts";
import type { AbortReason, SasDriver, SasView } from "../pairing/sas-driver.ts";
import {
  checkSasOrigin,
  joinSourceSas,
  startRecipientSas,
  type SasStartContext,
} from "../pairing/sas-start.ts";
import { beginSasEnrollment, checkRegistration, type PairingIdentity } from "../storage/index.ts";
import type { Account } from "./account-flow.ts";
import { startBrowserJoining } from "./device-flow.ts";
import { offerBrowser, type BrowserOffer } from "./qr-offer.ts";
import { selectRecipient } from "./qr-recipient.ts";
import type { Runtime } from "./runtime.ts";
import { checkSavedDeviceRevocation, SelfRevoked } from "./self-revocation.ts";

export interface SasControls {
  confirm(): Promise<void>;
  reject(): void;
  remainingMs(): number;
}

export interface SasUi {
  onView(view: SasView): void;
  onControls(controls: SasControls): void;
  /**
   * D1 only: the verified other device's key, once, after this attempt holds the handle (docs/ui-s5-plan.md 2.6). The
   * page copies it; a throw still frees the handle in `offerSas`'s `finally`.
   */
  onVerified?(peer: string): void;
  sleep?: NonNullable<SasStartContext["sleep"]>;
}

export class SasEnded extends Error {
  constructor(readonly reason: AbortReason) {
    super("SAS ended");
  }
}

async function compare(driver: SasDriver, ui: SasUi) {
  ui.onControls({
    confirm: () => driver.confirm(),
    reject: () => {
      driver.reject();
    },
    remainingMs: () => driver.remainingMs(),
  });
  driver.start();
  const result = await driver.result();
  if (!result.ok) throw new SasEnded(result.reason);
  return result;
}

export async function offerSas(
  account: Account,
  sid: string,
  name: string,
  ui: SasUi,
  signal?: AbortSignal,
): Promise<BrowserOffer> {
  const { rt, key, accountId } = account;
  checkSasOrigin(rt.origin);
  let source: SasSource | undefined;
  try {
    return await offerBrowser(
      account,
      name,
      async (lease, api) => {
        const driver = await joinSourceSas(
          { ...ui, wasm: rt.wasm, api, key, lease },
          sid,
          accountId,
        );
        const { handle, enrollment } = await compare(driver, ui);
        if (!("recipientKey" in handle)) {
          handle.free();
          throw new ApiFailure("invalid_response");
        }
        source = handle;
        ui.onVerified?.(handle.recipientKey);
        await checkRegistration(lease.writer);
        beginSasEnrollment(lease.writer, enrollment.remainingMs());
        return {
          recipientKey: handle.recipientKey,
          seal: (bundle, anchor, retained) =>
            retained === undefined
              ? handle.sealBundle(bundle, anchor)
              : handle.sealBundleB(bundle, anchor, retained),
        };
      },
      signal,
      "sas",
    );
  } finally {
    source?.free();
  }
}

const alreadyActive = new Error("device already active");

// oxlint-disable-next-line eslint/max-lines-per-function -- The lease owns selection, comparison and transfer of the WASM handle.
export async function joinSas(rt: Runtime, ui: SasUi, device?: DeviceKey, signal?: AbortSignal) {
  checkSasOrigin(rt.origin);
  try {
    return await startBrowserJoining(
      rt,
      async ({ api, key, lease, resuming }) => {
        let candidate: PairingIdentity | undefined;
        const driver = await startRecipientSas({
          ...ui,
          wasm: rt.wasm,
          api,
          key,
          lease,
          async afterRecord(comparisonApi) {
            if (resuming && (await checkSavedDeviceRevocation(rt, key.publicKey, lease.signal)))
              throw new SelfRevoked();
            const { server_time: serverTime } = await comparisonApi.server();
            const selected = await selectRecipient(
              rt,
              comparisonApi,
              key,
              resuming,
              lease,
              serverTime,
            );
            if (selected === null) throw alreadyActive;
            candidate = selected?.candidate;
            return selected?.pin;
          },
        });
        const { handle, enrollment } = await compare(driver, ui);
        if (!("openBundle" in handle)) {
          handle.free();
          throw new ApiFailure("invalid_response");
        }
        try {
          await checkRegistration(lease.writer);
          beginSasEnrollment(lease.writer, enrollment.remainingMs());
        } catch (error) {
          handle.free();
          throw error;
        }
        return new RecipientEnrollment(
          rt.wasm,
          lease.writer,
          api,
          key,
          "browser",
          candidate === undefined ? undefined : { candidate },
          handle,
        );
      },
      device,
      signal,
      "sas",
    );
  } catch (error) {
    if (error === alreadyActive) return null;
    throw error;
  }
}

/** A not-yet-arrived bundle or an inconclusive status keeps the same verified attempt. */
export function sasRecipientWaiting(error: unknown): boolean {
  return (
    error instanceof QrChecking ||
    (error instanceof ApiFailure &&
      ["not_found", "network", "unavailable", "rate_limited"].includes(error.code))
  );
}

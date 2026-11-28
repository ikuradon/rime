import type { RecoveryCapsule } from "../sync/recovery-capsule.ts";
import { ApiClient, ApiFailure } from "../api/index.ts";
import {
  currentDevicePublicKey,
  DeviceKeyConflictError,
  loadPairingIdentity,
  type DbSource,
  type PersistentStorage,
  type RecoveryBrowserStateKey,
} from "../storage/index.ts";
import type { PermissionLogOptions } from "../sync/log.ts";
import { publishMembership } from "../sync/membership.ts";
import { stageRecoveredLog } from "../sync/recovery.ts";
import {
  devices,
  openCurrentDevice,
  RecipientEnrollment,
  finishReshare,
  offerDevice,
  pairingInvite,
  reshareOperation,
  storedSource,
  type DeviceKey,
  type ReshareOperation,
} from "./index.ts";
import type { KitWasm, RecoveryRecipient } from "./recovery-kit.ts";
import { rememberDevice } from "./registration.ts";
import {
  removeRecoveryState,
  failure,
  getRecoveryState,
  saveRecoveryState,
} from "./recovery-state.ts";

interface ReplacementOffer {
  enrollmentId: string;
  operation: ReshareOperation;
}

async function resumeRecipient(wasm: KitWasm, db: DbSource, api: ApiClient, key: DeviceKey) {
  try {
    const resumed = await RecipientEnrollment.restartSigner(wasm, db, api, key, true);
    return resumed.status === "active" ? undefined : resumed.attempt;
  } catch (cause) {
    if (!(cause instanceof ApiFailure && cause.code === "unauthorized" && cause.status === 401))
      throw cause;
    // The browser can reserve its key before the server accepts its first pairing.
    if ((await loadPairingIdentity(db, api.origin, key.publicKey)) !== undefined) throw cause;
    return new RecipientEnrollment(wasm, db, api, key, "browser");
  }
}

/** D2. Its device key, both new shares and the recovered log live at the WebApp origin. */
export class RecoveryBrowser {
  private constructor(
    private readonly wasm: KitWasm,
    private readonly db: DbSource,
    private readonly api: ApiClient,
    private readonly key: DeviceKey,
    private readonly attempt?: RecipientEnrollment,
  ) {}

  static async open(
    wasm: KitWasm,
    db: DbSource,
    origin: string,
    canStart: boolean,
    fetcher?: typeof fetch,
  ): Promise<RecoveryBrowser> {
    const slot: RecoveryBrowserStateKey = { kind: "recovery-browser", origin };
    const [current, own] = await Promise.all([
      currentDevicePublicKey(db),
      getRecoveryState<{ deviceKey: string }>(db, slot),
    ]);
    if (current === null ? !canStart : own?.deviceKey !== current) failure();
    const key = current === null ? wasm.DeviceKey.generate() : await openCurrentDevice(wasm, db);
    try {
      const api = new ApiClient(origin, key, fetcher);
      await api.server();
      if (current === null) {
        await rememberDevice(db, key, slot);
        return new RecoveryBrowser(
          wasm,
          db,
          api,
          key,
          new RecipientEnrollment(wasm, db, api, key, "browser"),
        );
      }
      if (!canStart) return new RecoveryBrowser(wasm, db, api, key);
      const attempt = await resumeRecipient(wasm, db, api, key);
      return new RecoveryBrowser(wasm, db, api, key, attempt);
    } catch (error) {
      key.free();
      if (error instanceof DeviceKeyConflictError) failure();
      throw error;
    }
  }

  recipient(): RecoveryRecipient {
    return {
      deviceKey: this.key.publicKey,
      invite: this.attempt?.invite() ?? null,
      retainedUser: this.attempt?.retainedUserPair() ?? null,
    };
  }

  async activate(storage?: PersistentStorage): Promise<void> {
    await this.attempt?.finishBrowser(storage, true);
  }

  private async log() {
    const { wasm, api, db, key } = this;
    const identity = await loadPairingIdentity(db, api.origin, key.publicKey);
    if (!identity) failure();
    const log: PermissionLogOptions = {
      wasm,
      api,
      db,
      key,
      accountId: identity.accountId,
      anchor: identity.anchor,
      signerKey: identity.signer.groupKey,
    };
    return { log, kitKey: identity.senderKey };
  }

  async stage(capsule: RecoveryCapsule): Promise<void> {
    const { log, kitKey } = await this.log();
    await stageRecoveredLog(log, kitKey, capsule);
  }

  completeIfRevoked(): Promise<boolean> {
    return this.attempt ? Promise.resolve(false) : this.complete();
  }

  async complete(): Promise<boolean> {
    const { log, kitKey } = await this.log();
    const list = await devices(this.api);
    if (list.account_id !== log.accountId) failure();
    if (!list.devices.some((device) => device.device_key === kitKey && device.state === "revoked"))
      return false;
    await publishMembership(log);
    return true;
  }

  async offerReplacement(invite: string, expectedKey?: string): Promise<() => Promise<void>> {
    const { log } = await this.log();
    const { wasm, db, api, key } = this;
    const recipient = pairingInvite(invite, api.origin).device_key;
    if (expectedKey !== undefined && expectedKey !== recipient) failure();
    const ops = { user: reshareOperation(), signer: reshareOperation() };
    const source = storedSource(wasm, db, key, log.accountId, log.anchor);
    const offered = await offerDevice(
      wasm,
      db,
      api,
      source,
      invite,
      "Recovery kit",
      "recovery_kit",
      ops,
    );
    await saveRecoveryState(db, this.replacementSlot(recipient), [
      { enrollmentId: offered.user.enrollmentId, operation: ops.user },
      { enrollmentId: offered.signer.enrollmentId, operation: ops.signer },
    ] satisfies ReplacementOffer[]);
    return () => this.publishReplacement(recipient);
  }

  private replacementSlot(recipient: string) {
    return {
      kind: "replacement-kit",
      origin: this.api.origin,
      source: this.key.publicKey,
      recipient,
    } as const;
  }

  async publishReplacement(recipient: string): Promise<void> {
    const { log } = await this.log();
    const { db, api } = this;
    const list = await devices(api);
    if (
      list.account_id !== log.accountId ||
      !list.devices.some(
        (entry) =>
          entry.device_key === recipient &&
          entry.kind === "recovery_kit" &&
          (entry.state === "active" ||
            (entry.state === "revocation_pending" && (entry.revocation_at ?? 0) > api.now())),
      )
    )
      failure();
    await publishMembership(log);
    const slot = this.replacementSlot(recipient);
    const offers = await getRecoveryState<ReplacementOffer[]>(db, slot);
    if (offers) {
      await Promise.all(
        offers.map(({ enrollmentId, operation }) =>
          finishReshare(db, api, enrollmentId, operation),
        ),
      );
      await removeRecoveryState(db, slot);
    }
  }

  free(): void {
    this.attempt?.free();
    this.key.free();
  }
}

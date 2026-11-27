import type { RecoveryCapsule } from "../sync/recovery-capsule.ts";
import { ApiClient } from "../api/index.ts";
import {
  currentDevicePublicKey,
  DeviceKeyConflictError,
  loadPairingIdentity,
  type DbSource,
  type PersistentStorage,
} from "../storage/index.ts";
import type { PermissionLogOptions } from "../sync/log.ts";
import { publishMembership } from "../sync/membership.ts";
import { stagedRecovery, stageRecoveredLog } from "../sync/recovery.ts";
import {
  devices,
  openCurrentDevice,
  RecipientEnrollment,
  finishReshare,
  offerDevice,
  reshareOperation,
  storedSource,
  type DeviceKey,
} from "./index.ts";
import type { KitWasm, RecoveryRecipient } from "./recovery-kit.ts";
import { rememberDevice } from "./registration.ts";
import { failure, getMeta } from "./recovery-state.ts";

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
    const slot = `recovery-browser:${origin}`;
    const [current, own] = await Promise.all([
      currentDevicePublicKey(db),
      getMeta<{ deviceKey: string }>(db, slot),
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
      const restart = await RecipientEnrollment.restartSigner(wasm, db, api, key, true);
      return new RecoveryBrowser(
        wasm,
        db,
        api,
        key,
        restart.status === "active" ? undefined : restart.attempt,
      );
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
    };
    return { log, kitKey: identity.senderKey };
  }

  async stage(capsule: RecoveryCapsule): Promise<void> {
    const { log, kitKey } = await this.log();
    await stageRecoveredLog(log, kitKey, capsule);
  }

  async hasTransfer(): Promise<boolean> {
    const { log } = await this.log();
    return (await stagedRecovery(log)) !== undefined;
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

  async offerReplacement(invite: string): Promise<() => Promise<void>> {
    const { log } = await this.log();
    const { wasm, db, api, key } = this;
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
    return async () => {
      await publishMembership(log);
      await Promise.all([
        finishReshare(db, api, offered.user.enrollmentId, ops.user),
        finishReshare(db, api, offered.signer.enrollmentId, ops.signer),
      ]);
    };
  }

  free(): void {
    this.attempt?.free();
    this.key.free();
  }
}

// oxlint-disable import/max-dependencies, eslint/max-lines -- Recovery owns verification and the kit lease through the handoff.
import { registrationClient } from "./writer-client.ts";
import { StaleRecoveryHead, type RecoveryCapsule } from "../sync/recovery-capsule.ts";
import type { KeyPurpose, SyncHead, SyncRecords } from "@rime/api-types";
import { ApiFailure, jobProtocol, type ApiClient } from "../api/index.ts";
import {
  acquireRegistration,
  failure,
  getRecoveryState,
  removeRecoveryState,
  saveRecoveryState,
  type DbSource,
  type RegistrationLease,
} from "../storage/index.ts";
import { RECOVERED_BROWSER_NAME } from "./recovery-names.ts";
import { exportRecovery, readKitLog } from "../sync/recovery.ts";
import { sameHead, type CrossedRepair } from "../sync/read.ts";
import { throwLogBasisFailure, unverifiedLogBasis, type LogBasis } from "../sync/log-basis.ts";
import type { LogRepairWasm } from "../sync/wasm.ts";
import {
  devices,
  finishReshare,
  offerReshare,
  pairingInvite,
  recoverySource,
  reshareOperation,
  revokeDevice,
  type AccountWasm,
  type KitEnrollment,
  type ResharedPair,
  type ReshareOperation,
  type ReshareSource,
  type SaveAndReadKit,
} from "./index.ts";
import { RecoveryCapacity } from "./recovery-capacity.ts";

/** The kit and recovery pages load every recovery entry point, including F9 log repair. */
export type KitWasm = AccountWasm & LogRepairWasm;

type Both<T> = Record<KeyPurpose, T>;
interface Offers {
  pairs: Both<ResharedPair>;
  ops: Both<ReshareOperation>;
}

export interface RecoveryRecipient {
  deviceKey: string;
  invite: string | null;
  retainedUser: string | null;
}

/** D1. Only the kit origin holds these key and share handles. */
export class RecoveryKit {
  private recipient?: string;
  private handedOff?: SyncHead;
  private verifiedHead?: SyncHead;
  private offerAnchor?: Uint8Array;
  private lease: RegistrationLease | undefined;
  private readonly capacity: RecoveryCapacity;

  private get db(): DbSource {
    return this.lease?.writer ?? this.connection;
  }

  private get api(): ApiClient {
    return this.lease === undefined
      ? this.client
      : registrationClient(this.client, this.lease.writer);
  }

  async release(): Promise<void> {
    const lease = this.lease;
    await lease?.end();
    if (this.lease === lease) this.lease = undefined;
  }

  private constructor(
    private readonly wasm: KitWasm,
    private readonly connection: DbSource,
    private readonly client: ApiClient,
    private readonly source: ReshareSource,
    private readonly signerKey: string,
    private readonly basis?: LogBasis,
  ) {
    this.capacity = new RecoveryCapacity(source.accountId, source.key.publicKey);
  }

  static async open(
    wasm: KitWasm,
    db: DbSource,
    origin: string,
    file: Uint8Array,
    fetcher?: typeof fetch,
    basis?: LogBasis,
    protocol: 1 | 2 = jobProtocol,
  ): Promise<RecoveryKit> {
    const { api, source, signerKey } = await recoverySource(wasm, origin, file, fetcher, protocol);
    const kit = new RecoveryKit(wasm, db, api, source, signerKey, basis);
    try {
      await kit.checkLog();
      return kit;
    } catch (error) {
      kit.free();
      throw error;
    }
  }

  private reader() {
    return {
      wasm: this.wasm,
      api: this.api,
      accountId: this.source.accountId,
      key: this.source.key,
      signerKey: this.signerKey,
    };
  }

  private async checkLog(): Promise<void> {
    const reader = this.reader();
    const previous = this.verifiedHead;
    const basis =
      previous === undefined ? this.basis : { accountId: reader.accountId, head: previous };
    if (basis !== undefined && basis.accountId !== reader.accountId) throw unverifiedLogBasis;
    try {
      const crossed: CrossedRepair[] = [];
      const row = await readKitLog(reader, this.source.anchor, basis?.head, crossed);
      this.verifiedHead = row.head;
      // 4.7 の offer の封入は、最後に越えた過去の H+1 のアンカー（無ければ作成時のもの）。capsule の head 以下（R-c）。
      this.offerAnchor = crossed.at(-1)?.anchor ?? this.source.anchor;
    } catch (error) {
      if (error instanceof ApiFailure && (error.code === "unavailable" || error.code === "network"))
        throw error;
      if (this.basis !== undefined) throwLogBasisFailure(error);
      throw error;
    }
  }

  private slot(recipient: string) {
    return {
      kind: "kit-recovery",
      origin: this.api.origin,
      source: this.source.key.publicKey,
      recipient,
    } as const;
  }

  async offer(recipient: RecoveryRecipient, signal?: AbortSignal): Promise<void> {
    if (this.lease !== undefined) failure();
    this.lease = await acquireRegistration(this.connection, {
      kind: "kit-offer",
      origin: this.client.origin,
      expected: null,
      ...(signal === undefined ? {} : { signal }),
    });
    try {
      await this.offerOwned(recipient);
    } catch (error) {
      await this.release();
      throw error;
    }
  }

  private async offerOwned({ deviceKey, invite, retainedUser }: RecoveryRecipient): Promise<void> {
    if (this.recipient !== undefined) failure();
    await this.checkLog();
    const { wasm, db, api, source } = this;
    const slot = this.slot(deviceKey);
    const previous = await getRecoveryState<Offers>(db, slot);
    if (invite === null) {
      if (!previous || retainedUser !== null) failure();
      this.recipient = deviceKey;
      return;
    }
    if (pairingInvite(invite, api.origin).device_key !== deviceKey) failure();
    const ops = { user: reshareOperation(), signer: reshareOperation() };
    const sealed = { ...source, anchor: this.offerAnchor ?? source.anchor };
    const offer = (purpose: KeyPurpose) =>
      offerReshare(
        wasm,
        db,
        api,
        sealed,
        invite,
        RECOVERED_BROWSER_NAME,
        "browser",
        purpose,
        ops[purpose],
      );
    let user: ResharedPair;
    if (retainedUser === null) {
      // A successful A offer reserves the device's slot for B.
      user = await offer("user").catch((cause: unknown) =>
        this.capacity.rejectAdmission(api, cause, deviceKey),
      );
    } else {
      if (previous?.pairs.user.pairId !== retainedUser) failure();
      ops.user = previous.ops.user;
      user = previous.pairs.user;
    }
    const pairs = { user, signer: await offer("signer") };
    await saveRecoveryState(db, slot, { pairs, ops });
    this.recipient = deviceKey;
    if (previous) await this.clean(previous, retainedUser);
  }

  async revokeLostBrowser(key: string, signal?: AbortSignal): Promise<boolean> {
    if (this.lease !== undefined) failure();
    this.lease = await acquireRegistration(this.connection, {
      kind: "kit-offer",
      origin: this.client.origin,
      expected: null,
      ...(signal === undefined ? {} : { signal }),
    });
    try {
      return await this.capacity.revokeLostBrowser(this.api, key);
    } finally {
      await this.release();
    }
  }

  private async clean({ pairs, ops }: Offers, keep: string | null = null): Promise<void> {
    const clean = (purpose: KeyPurpose) =>
      pairs[purpose].pairId === keep
        ? Promise.resolve()
        : finishReshare(this.db, this.api, pairs[purpose].enrollmentId, ops[purpose]);
    await Promise.all([clean("user"), clean("signer")]);
  }

  async handoff(): Promise<RecoveryCapsule> {
    const recipient = this.recipient;
    if (recipient === undefined) failure();
    const list = await devices(this.api);
    const device = list.devices.find((entry) => entry.device_key === recipient);
    const offer = await getRecoveryState<Offers>(this.db, this.slot(recipient));
    if (!offer || device?.kind !== "browser" || device.state !== "active") failure();
    for (const purpose of ["user", "signer"] as const) {
      if (
        !device.pairs.some(
          (pair) =>
            pair.pair_id === offer.pairs[purpose].pairId &&
            pair.purpose === purpose &&
            pair.state === "active",
        )
      )
        failure();
    }
    const capsule = await exportRecovery(
      this.reader(),
      this.source,
      list,
      offer.pairs,
      this.verifiedHead,
    );
    this.verifiedHead = capsule.head;
    this.handedOff = { ...capsule.head };
    return capsule;
  }

  async retire(head: SyncHead): Promise<void> {
    const recipient = this.recipient;
    if (recipient === undefined || !this.handedOff || !sameHead(head, this.handedOff)) failure();
    const slot = this.slot(recipient);
    const offer = await getRecoveryState<Offers>(this.db, slot);
    if (!offer) failure();
    // The handoff already verified this head. Check for any newer record
    // immediately before revocation, without reading the whole log again.
    const latest = await this.api.request<SyncRecords>("GET", `/v1/sync/records/after/${head.seq}`);
    if (!Array.isArray(latest.records)) failure();
    if (!sameHead(latest.head, head) || latest.records.length > 0) throw new StaleRecoveryHead();
    const result = await revokeDevice(this.api, this.source.key.publicKey);
    if (result.state !== "revoked") failure();
    await this.clean(offer);
    await removeRecoveryState(this.db, slot);
    await this.release();
  }

  free(): void {
    void this.release().catch(() => {});
    this.source.key.free();
  }
}

export { BrowserSlotsFull } from "./recovery-state.ts";

/** Verify the actual file with the kit's key against the current permission log. */
export async function verifySavedKit(
  wasm: KitWasm,
  db: DbSource,
  origin: string,
  file: Uint8Array,
  fetcher?: typeof fetch,
): Promise<void> {
  const kit = await RecoveryKit.open(wasm, db, origin, file, fetcher);
  kit.free();
}

/** A saved kit is ready only once it can read the verified current epoch.
 * publish runs on the browser that offered the kit, after both confirms. */
export async function activateReplacementKit(
  wasm: KitWasm,
  db: DbSource,
  origin: string,
  enrollment: KitEnrollment,
  saveAndRead: SaveAndReadKit,
  publish: () => Promise<void>,
  fetcher?: typeof fetch,
): Promise<void> {
  const file = await enrollment.activate(saveAndRead);
  try {
    await publish();
    await verifySavedKit(wasm, db, origin, file, fetcher);
  } finally {
    file.fill(0);
  }
}

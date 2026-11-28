import { StaleRecoveryHead, type RecoveryCapsule } from "../sync/recovery-capsule.ts";
import type { KeyPurpose, SyncHead, SyncRecords } from "@rime/api-types";
import type { ApiClient } from "../api/index.ts";
import { standaloneWriter, type DbSource, type Writer } from "../storage/index.ts";
import { exportRecovery, readKitLog } from "../sync/recovery.ts";
import { sameHead } from "../sync/read.ts";
import type { RecoveryWasm } from "../sync/wasm.ts";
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
import { dropMeta, failure, getMeta, putMeta } from "./recovery-state.ts";
import { RecoveryCapacity } from "./recovery-capacity.ts";

export type KitWasm = AccountWasm & RecoveryWasm;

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
  private readonly capacity: RecoveryCapacity;
  /** The kit is not a pairing trial: it writes as a standalone flow (no lock, no generation). */
  private readonly writer: Writer;

  private constructor(
    private readonly wasm: KitWasm,
    private readonly db: DbSource,
    private readonly api: ApiClient,
    private readonly source: ReshareSource,
  ) {
    this.writer = standaloneWriter(db, "recovery");
    this.capacity = new RecoveryCapacity(api, source.accountId, source.key.publicKey);
  }

  static async open(
    wasm: KitWasm,
    db: DbSource,
    origin: string,
    file: Uint8Array,
    fetcher?: typeof fetch,
  ): Promise<RecoveryKit> {
    const { api, source } = await recoverySource(wasm, origin, file, fetcher);
    const kit = new RecoveryKit(wasm, db, api, source);
    try {
      await readKitLog(kit.reader(), source.anchor);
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
    };
  }

  private slot(recipient: string): string {
    return `kit-recovery:${this.api.origin}:${this.source.key.publicKey}:${recipient}`;
  }

  async offer({ deviceKey, invite, retainedUser }: RecoveryRecipient): Promise<void> {
    if (this.recipient !== undefined) failure();
    const { wasm, db, api, source } = this;
    const slot = this.slot(deviceKey);
    const previous = await getMeta<Offers>(db, slot);
    if (invite === null) {
      if (!previous || retainedUser !== null) failure();
      this.recipient = deviceKey;
      return;
    }
    if (pairingInvite(invite, api.origin).device_key !== deviceKey) failure();
    const ops = { user: reshareOperation(), signer: reshareOperation() };
    const offer = (purpose: KeyPurpose) =>
      offerReshare(
        wasm,
        this.writer,
        api,
        source,
        invite,
        "Recovered browser",
        "browser",
        purpose,
        ops[purpose],
      );
    let user: ResharedPair;
    if (retainedUser === null) {
      // A successful A offer reserves the device's slot for B.
      user = await offer("user").catch((cause: unknown) =>
        this.capacity.rejectAdmission(cause, deviceKey),
      );
    } else {
      if (previous?.pairs.user.pairId !== retainedUser) failure();
      ops.user = previous.ops.user;
      user = previous.pairs.user;
    }
    const pairs = { user, signer: await offer("signer") };
    await putMeta(this.writer, slot, { pairs, ops });
    this.recipient = deviceKey;
    if (previous) await this.clean(previous, retainedUser);
  }

  revokeLostBrowser(key: string): Promise<boolean> {
    return this.capacity.revokeLostBrowser(key);
  }

  private async clean({ pairs, ops }: Offers, keep: string | null = null): Promise<void> {
    const clean = (purpose: KeyPurpose) =>
      pairs[purpose].pairId === keep
        ? Promise.resolve()
        : finishReshare(this.writer, this.api, pairs[purpose].enrollmentId, ops[purpose]);
    await Promise.all([clean("user"), clean("signer")]);
  }

  async handoff(): Promise<RecoveryCapsule> {
    const recipient = this.recipient;
    if (recipient === undefined) failure();
    const list = await devices(this.api);
    const device = list.devices.find((entry) => entry.device_key === recipient);
    const offer = await getMeta<Offers>(this.db, this.slot(recipient));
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
    const capsule = await exportRecovery(this.reader(), this.source, list, offer.pairs);
    this.handedOff = { ...capsule.head };
    return capsule;
  }

  async retire(head: SyncHead): Promise<void> {
    const recipient = this.recipient;
    if (recipient === undefined || !this.handedOff || !sameHead(head, this.handedOff)) failure();
    const slot = this.slot(recipient);
    const offer = await getMeta<Offers>(this.db, slot);
    if (!offer) failure();
    // The handoff already verified this head. Check for any newer record
    // immediately before revocation, without reading the whole log again.
    const latest = await this.api.request<SyncRecords>("GET", `/v1/sync/records/after/${head.seq}`);
    if (!Array.isArray(latest.records)) failure();
    if (!sameHead(latest.head, head) || latest.records.length > 0) throw new StaleRecoveryHead();
    const result = await revokeDevice(this.api, this.source.key.publicKey);
    if (result.state !== "revoked") failure();
    await this.clean(offer);
    await dropMeta(this.writer, slot);
  }

  free(): void {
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

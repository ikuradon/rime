// oxlint-disable import/max-dependencies, eslint/max-lines -- The new browser owns both the 4.7 recovery and the F9 repair publication and its retirement.
import { registrationClient } from "./writer-client.ts";
import type { RecoveryCapsule } from "../sync/recovery-capsule.ts";
import type { SyncHead } from "@rime/api-types";
import type { RepairCapsule } from "../sync/repair-capsule.ts";
import {
  publishRepair,
  resumeRepair,
  type RepairPublished,
  type RepairResume,
} from "../sync/repair-publish.ts";
import { ApiClient, ApiFailure, jobProtocol } from "../api/index.ts";
import {
  acquireRegistration,
  failure,
  getRecoveryState,
  removeRecoveryState,
  saveRecoveryState,
  completeRegistration,
  currentDevicePublicKey,
  type RegistrationLease,
  DeviceKeyConflictError,
  loadPairingIdentity,
  type DbSource,
  type PersistentStorage,
  cancellationEnrollmentIds,
  completeRegistrationCancellation,
  inspectRegistrationCancellation,
} from "../storage/index.ts";
import { revokedAfterRefusal } from "./own-revocation.ts";
import { RECOVERY_KIT_NAME } from "./recovery-names.ts";
import { openPermissionLog, type PermissionLogOptions } from "../sync/log.ts";
import { PermissionLogStopped } from "../sync/failure.ts";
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
import { confirmOfferAnchor, offerAnchor, sealGate } from "./offer-anchor.ts";

/**
 * 新しいキットに渡すアンカーを選ぶための、最新まで読んだスナップショット。読み終えても書けない（`writeBlocked`）
 * スナップショットは、ほかの追加（`snapshotOf(log, true)`）と同じく使わない。権限ログの公開は有効化の後なので、
 * その前に止める（t485 P3-3）。
 */
async function writableSnapshot(log: PermissionLogOptions) {
  const read = await openPermissionLog(log).catchUp();
  if (read.result !== "current")
    throw read.result === "unavailable"
      ? new PermissionLogStopped(read.reason)
      : new ApiFailure("invalid_request");
  if (read.snapshot.writeBlocked !== undefined)
    throw new PermissionLogStopped(read.snapshot.writeBlocked);
  return read.snapshot;
}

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
    private readonly lease: RegistrationLease,
    private attempt?: RecipientEnrollment,
  ) {}

  /**
   * Resumes this browser's recovery, or starts one in a browser without a device (`canStart`). A device that was revoked
   * counts as none: a browser that does not know of it yet learns it here, from the server's proof only (t549).
   */
  static async open(
    wasm: KitWasm,
    db: DbSource,
    origin: string,
    canStart: boolean,
    fetcher?: typeof fetch,
    signal?: AbortSignal,
    protocol: 1 | 2 = jobProtocol,
  ): Promise<RecoveryBrowser> {
    const opening = () =>
      RecoveryBrowser.openSaved(wasm, db, origin, canStart, fetcher, signal, protocol);
    try {
      return await opening();
    } catch (error) {
      const server = {
        origin,
        protocol,
        ...(fetcher === undefined ? {} : { fetcher }),
        ...(signal === undefined ? {} : { signal }),
      };
      if (!canStart || !(await revokedAfterRefusal(error, wasm, db, server))) throw error;
    }
    return opening();
  }

  private static async openSaved(
    wasm: KitWasm,
    db: DbSource,
    origin: string,
    canStart: boolean,
    fetcher: typeof fetch | undefined,
    signal: AbortSignal | undefined,
    protocol: 1 | 2,
  ): Promise<RecoveryBrowser> {
    const lease = await acquireRegistration(db, {
      kind: "recover",
      origin,
      ...(signal === undefined ? {} : { signal }),
    });
    const writer = lease.writer;
    let key: DeviceKey | undefined;
    try {
      const [current, own] = await Promise.all([
        currentDevicePublicKey(writer),
        getRecoveryState<{ deviceKey: string }>(writer, { kind: "recovery-browser", origin }),
      ]);
      if (current === null ? !canStart : own?.deviceKey !== current) failure();
      key = current === null ? wasm.DeviceKey.generate() : await openCurrentDevice(wasm, writer);
      const api = registrationClient(new ApiClient(origin, protocol, key, fetcher), lease.writer);
      await api.server();
      if (current === null) {
        await rememberDevice(writer, key);
        return new RecoveryBrowser(
          wasm,
          writer,
          api,
          key,
          lease,
          new RecipientEnrollment(wasm, writer, api, key, "browser"),
        );
      }
      if (!canStart) return new RecoveryBrowser(wasm, writer, api, key, lease);
      const attempt = await resumeRecipient(wasm, writer, api, key);
      return new RecoveryBrowser(wasm, writer, api, key, lease, attempt);
    } catch (error) {
      key?.free();
      await lease.end();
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
    await this.attempt?.finishBrowser(storage, true, false);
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

  /** F9 の N の保存（端末一覧を読まない）。 */
  async activateRepair(storage?: PersistentStorage): Promise<void> {
    await this.attempt?.finishRepairBrowser(storage);
  }

  /**
   * F9 の N。別のキットの期限の墓標で保存の確定が版の競合になった後、同じ回の再共有を受け直す新しい招待
   * （確定済みの user は `retainedUser`）。旧い招待のセッションと開いた持ち分は捨てる。
   */
  async restartRepair(): Promise<RecoveryRecipient> {
    const previous = this.attempt;
    if (previous === undefined) failure();
    this.attempt = undefined;
    previous.free();
    this.attempt = await RecipientEnrollment.restartRepair(this.wasm, this.db, this.api, this.key);
    return this.recipient();
  }

  /**
   * F9 の N。K が同じ回をサーバで中止した（N の資格は回の終了で失効した）後、この試みの保存を片付ける。
   * 既存の登録の取消し（`completeRegistrationCancellation`）と同じ取引で、予約・回復の印・現在の鍵の指し先と、
   * 試みに結ぶ未完了の要求を消す。これで同じブラウザの次の復旧の窓は新しい鍵から始まり、失効した N の識別・鍵・
   * 持ち分を新しい回へ持ち越さない（アカウントに結んだ鍵と識別は、既存の取消しと同じく照合のために残す）。
   * 登録の完了（公開の後）を済ませた N や、予約が想定と違うときは何もせず false。
   */
  async retireRepair(): Promise<boolean> {
    const writer = this.lease.writer;
    const before = await inspectRegistrationCancellation(writer);
    if (
      before?.kind !== "recover" ||
      before.origin !== this.api.origin ||
      before.key !== this.key.publicKey
    )
      return false;
    // サーバが回の中止を受け付け、N の登録はすべて閉じている。試みに結ぶ要求の登録も閉じたものとして扱う。
    const ids = new Set(cancellationEnrollmentIds(before));
    for (const op of before.operations) {
      const id = /\/v1\/enrollments\/([0-9a-f]{64})\/(?:messages|takeover)$/u.exec(op.kind)?.[1];
      if (id !== undefined) ids.add(id);
    }
    this.attempt?.free();
    this.attempt = undefined;
    return completeRegistrationCancellation(writer, before, [...ids]);
  }

  /**
   * F9 の N の公開。範囲と grant を自分で検証してから公開し、新しい世代を保存して登録を終えてから回の証拠を消す
   * （登録の完了は証拠を消す前。途中で止まっても `resumeRepair` が同じ順で終える）。結果が不明なら、同じ公開の
   * 再送（`RepairUnconfirmed.retry`）も同じ順で行う。
   */
  async publishRepair(capsule: RepairCapsule): Promise<SyncHead> {
    const { log, kitKey } = await this.log();
    return publishRepair({ ...log, wasm: this.wasm }, kitKey, capsule, () => this.settleRepair());
  }

  /**
   * 公開の後・後片付けの前に失われた F9 を、保存した回の証拠から再開する（無ければ `none`）。`published`
   * （同じページが保った公開の回と候補）があれば、証拠が消えた後でも、検証済みの記録の H+1 から完了を確かめる。
   */
  async resumeRepair(published?: RepairPublished): Promise<RepairResume> {
    const identity = await loadPairingIdentity(this.db, this.api.origin, this.key.publicKey);
    if (!identity) return "none";
    const { log, kitKey } = await this.log();
    return resumeRepair({ ...log, wasm: this.wasm }, kitKey, () => this.settleRepair(), published);
  }

  /** H+1 の保存の後の登録の完了。予約が既に無ければ何もしない（やり直してよい）。 */
  private settleRepair(): Promise<void> {
    return completeRegistration(this.db, this.api.origin, this.key.publicKey);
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
    await completeRegistration(this.db, this.api.origin, this.key.publicKey);
    return true;
  }

  async offerReplacement(invite: string, expectedKey?: string): Promise<() => Promise<void>> {
    const { log } = await this.log();
    const { wasm, db, api, key } = this;
    const recipient = pairingInvite(invite, api.origin).device_key;
    if (expectedKey !== undefined && expectedKey !== recipient) failure();
    // この端末の権限ログを最新まで読み、復旧の後なら越えた H+1 のアンカーを渡す（N のペアリングのアンカーは P 以前）。
    const anchor = offerAnchor(wasm, log.anchor, await writableSnapshot(log));
    const ops = { user: reshareOperation(), signer: reshareOperation() };
    // 両方の用途が ticket を得た後、封の前にログを読み直す。途中で次の復旧が終わっていれば、どちらも封をせずに止める。
    const gate = sealGate(2, () =>
      confirmOfferAnchor(wasm, log.anchor, anchor, () => writableSnapshot(log)),
    );
    const source = storedSource(wasm, db, key, log.accountId, anchor, gate);
    const offered = await offerDevice(
      wasm,
      db,
      api,
      source,
      invite,
      RECOVERY_KIT_NAME,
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

  /** 登録のリースの signal。期限・ページの終わり・`release` で止まる（止まった後は、このブラウザで送れない）。 */
  get signal(): AbortSignal {
    return this.lease.signal;
  }

  release(): Promise<void> {
    return this.lease.end();
  }

  free(): void {
    void this.release().catch(() => {});
    this.attempt?.free();
    this.key.free();
  }
}
